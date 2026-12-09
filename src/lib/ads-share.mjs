// Impression share — of all the impressions a search term served, how many
// were yours? `POST /v1/insights/apps/impression-share/query`.
//
// Verified live 2026-12-08 (read-only). v5 made this an async custom report
// (create → poll → fetch), which is why shipkit never read it; v1 answers in
// one call:
//   {timeRange: {start, end, granularity: DAILY|WEEKLY_SUN_SAT},
//    filters?: [promotedObjectId IN [..], countryOrRegion EQUALS, searchTerm EQUALS],
//    sorting?, pagination}
//   → {result: {rows: [{week|day, searchTerm, countryOrRegion, promotedObjectId,
//       appName, rank: number|null, searchPopularity1to5,
//       lowImpressionShare, highImpressionShare}]}}
// Shares are fractions (0.23 = 23%), given as a low–high band. `rank` is your
// position among the apps that showed on the term, null when you never did.
// Range caps: 28 days WEEKLY_SUN_SAT, 30 days DAILY (LIMIT_EXCEEDED_FIELD).
// There is no campaign filter and no FIRST_SLOT/ALL_SLOTS split, whatever the
// preview guide said: a filter on campaignId or a slot field is refused.
import { c, heading, note, step, table } from '../log.mjs';
import { num } from './fmt.mjs';
import { v1Request } from './ads-http.mjs';

const PATH = 'insights/apps/impression-share/query';
const PAGE = 1000;

/**
 * One page of the request.
 * @param {{window: {start: string, end: string, granularity: string}, adamId?: string|number|null, country?: string|null, offset?: number}} q
 */
export function shareBody({ window, adamId = null, country = null, offset = 0 }) {
	const filters = [
		...(adamId ? [{ field: 'promotedObjectId', operator: 'IN', value: [Number(adamId)] }] : []),
		...(country ? [{ field: 'countryOrRegion', operator: 'EQUALS', value: country.toUpperCase() }] : []),
	];
	return { timeRange: window, ...(filters.length ? { filters } : {}), pagination: { offset, pageSize: PAGE } };
}

/** @typedef {{period: string, term: string, country: string, app: string, rank: number|null, tier: number, low: number, high: number}} ShareRow */

/**
 * An answer's rows, in shipkit's names.
 * @param {any} payload @returns {ShareRow[]}
 */
export function shareRows(payload) {
	const rows = payload?.result?.rows;
	if (!Array.isArray(rows)) return [];
	return rows
		.filter((r) => r && typeof r.searchTerm === 'string')
		.map((r) => ({
			period: String(r.week ?? r.day ?? ''),
			term: r.searchTerm,
			country: String(r.countryOrRegion ?? ''),
			app: String(r.appName ?? ''),
			rank: typeof r.rank === 'number' ? r.rank : null,
			tier: num(r.searchPopularity1to5),
			low: num(r.lowImpressionShare),
			high: num(r.highImpressionShare),
		}));
}

/** @typedef {{term: string, country: string, latest: ShareRow, periods: number, average: number, verdict: string}} TermShare */

/**
 * What a share says about a term. Never shown → you are not entering the
 * auction (bid, budget, relevance); shown but under a tenth → you enter and
 * mostly lose it (bid); otherwise nothing to say.
 * @param {ShareRow} r @returns {string}
 */
export function shareVerdict(r) {
	if (r.rank === null && r.high === 0) return 'not shown';
	if (r.high < 0.1) return 'losing';
	return '';
}

/**
 * One line per term and storefront: the latest period, and the mean of the
 * band's top across every period it appeared in. Sorted by latest share.
 * @param {ShareRow[]} rows @returns {TermShare[]}
 */
export function summariseShare(rows) {
	/** @type {Map<string, ShareRow[]>} */
	const byTerm = new Map();
	for (const r of rows) {
		const key = `${r.country}|${r.term}`;
		byTerm.set(key, [...(byTerm.get(key) ?? []), r]);
	}
	return [...byTerm.values()]
		.map((list) => {
			const sorted = [...list].sort((a, b) => a.period.localeCompare(b.period));
			const latest = /** @type {ShareRow} */ (sorted.at(-1));
			const average = sorted.reduce((s, r) => s + r.high, 0) / sorted.length;
			return { term: latest.term, country: latest.country, latest, periods: sorted.length, average, verdict: shareVerdict(latest) };
		})
		.sort((a, b) => b.latest.high - a.latest.high || a.term.localeCompare(b.term));
}

/**
 * Every row for the window, paged.
 * @param {string|number} adAccountId
 * @param {{window: {start: string, end: string, granularity: string}, adamId?: string|number|null, country?: string|null}} q
 * @param {{fetch?: typeof globalThis.fetch, max?: number}} [opts]
 * @returns {Promise<ShareRow[]>}
 */
export async function pullShare(adAccountId, q, { fetch, max = 20000 } = {}) {
	/** @type {ShareRow[]} */
	const out = [];
	for (let offset = 0; out.length < max; offset += PAGE) {
		const page = shareRows(await v1Request(PATH, { adAccountId, method: 'POST', body: shareBody({ ...q, offset }), ...(fetch ? { fetch } : {}) }));
		out.push(...page);
		if (page.length < PAGE) break;
	}
	return out;
}

/** @param {number} n */
const pct = (n) => `${Math.round(n * 100)}%`;
/** A low–high band, collapsed when Apple gives one number. @param {ShareRow} r */
const band = (r) => (r.low === r.high ? pct(r.high) : `${pct(r.low)}–${pct(r.high)}`);

/**
 * The table `ship ads share` prints.
 * @param {{window: {start: string, end: string}, terms: TermShare[], top: number}} view
 */
export function printShare({ window, terms, top }) {
	heading(`Impression share · ${window.start} → ${window.end}`);
	if (!terms.length) {
		note('no search term showed your ads in this window — a paused account has nothing to share');
		return;
	}
	table(terms.slice(0, top), [
		{ header: 'term', get: (t) => t.term },
		{ header: 'cc', get: (t) => t.country },
		{ header: 'latest', get: (t) => band(t.latest) },
		{ header: 'avg', get: (t) => pct(t.average) },
		{ header: 'rank', get: (t) => t.latest.rank ?? '—' },
		{ header: 'popularity', get: (t) => `${t.latest.tier}/5` },
		{ header: 'weeks', get: (t) => t.periods },
		{ header: '', get: (t) => (t.verdict === 'not shown' ? c.red(t.verdict) : t.verdict ? c.yellow(t.verdict) : '') },
	]);
	const losing = terms.filter((t) => t.verdict === 'losing').length;
	const unseen = terms.filter((t) => t.verdict === 'not shown').length;
	step(`${terms.length} terms · ${losing} under 10% share · ${unseen} not shown in their last week on record`);
	note(c.dim('under 10%: you enter the auction and mostly lose it — a bid question. not shown: you are not entering at all — bid floor, budget or relevance.'));
	if (terms.length > top) note(c.dim(`${terms.length - top} more — --top ${terms.length}, or --json`));
}
