// Apple Ads Search Term Popularity — `POST /v1/insights/apps/search-term-popularity/query`.
//
// What it is, verified live on 2026-12-08: a leaderboard of the top 500 search
// terms per App Store genre and storefront, by week or by month. It is not a
// per-term oracle — a term outside a genre's top 500 is simply absent (offset
// 500 answers nothing), so a 3-4 word long-tail candidate will usually miss.
// What it gives that nothing else in shipkit sees: which head terms in your
// genre are rising or falling week over week, and a `searchTerm CONTAINS`
// filter that turns the leaderboard into harvest seeds.
//
// Grammar, from the live probe (the preview guide had `granularity` at the top
// level; Apple refuses it there):
//   {timeRange: {start, end, granularity: WEEKLY_SUN_SAT|MONTHLY},
//    filters: [genre EQUALS, countryOrRegion EQUALS, searchTerm CONTAINS?],
//    pagination: {offset, pageSize ≤ 500}}
//   → {result: {rows: [{week|month, countryOrRegion, genre, searchTerm,
//       rankInGenre, searchPopularityInGenre, searchPopularity1to100,
//       searchPopularity1to5}]}}
// `countryOrRegion IN [..]` answers zero rows, so one storefront per call.
import { ShipError, c, heading, note, step, table } from '../log.mjs';
import { DAY_MS, isoDay } from './dates.mjs';
import { num } from './fmt.mjs';
import { v1Request } from './ads-http.mjs';

const POPULARITY_PATH = 'insights/apps/search-term-popularity/query';
const PAGE = 500;

/** Apple's genre enum for this report — not the App Store category ids. */
const GENRES = [
	'BUSINESS', 'EDUCATION', 'ENTERTAINMENT', 'FINANCE', 'FOOD_DRINK', 'GAMES', 'HEALTH_FITNESS', 'LIFESTYLE',
	'NEW_PUBLICATION', 'PHOTO_VIDEO', 'PRODUCTIVITY_UTILITIES', 'SHOPPING', 'SOCIAL_NETWORKING', 'SPORTS', 'TRAVEL',
];

/** App Store Connect category names that fold into one of Apple Ads' genres. */
const ALIASES = {
	UTILITIES: 'PRODUCTIVITY_UTILITIES', PRODUCTIVITY: 'PRODUCTIVITY_UTILITIES',
	HEALTH_AND_FITNESS: 'HEALTH_FITNESS', MEDICAL: 'HEALTH_FITNESS',
	FOOD_AND_DRINK: 'FOOD_DRINK', PHOTO_AND_VIDEO: 'PHOTO_VIDEO', SOCIAL: 'SOCIAL_NETWORKING',
	NEWS: 'NEW_PUBLICATION', BOOKS: 'NEW_PUBLICATION', MAGAZINES_AND_NEWSPAPERS: 'NEW_PUBLICATION',
};

/**
 * A genre as the report wants it, from whatever the user typed — `utilities`,
 * `Health & Fitness`, `PRODUCTIVITY_UTILITIES` — or null when it is none.
 * @param {unknown} input @returns {string|null}
 */
export function genreOf(input) {
	if (typeof input !== 'string' || !input.trim()) return null;
	const key = input.trim().toUpperCase().replace(/&/g, 'AND').replace(/[^A-Z]+/g, '_').replace(/^_|_$/g, '');
	if (GENRES.includes(key)) return key;
	return ALIASES[/** @type {keyof typeof ALIASES} */ (key)] ?? null;
}

/**
 * The last `count` complete periods before `now`: Sunday-to-Saturday weeks, or
 * calendar months. The week in progress is never asked for — Apple has no row
 * for it yet, and a half week would read as a fall.
 * @param {{monthly?: boolean, count?: number, now?: number}} [opts]
 * @returns {{start: string, end: string, granularity: 'WEEKLY_SUN_SAT'|'MONTHLY'}}
 */
export function popularityWindow({ monthly = false, count = 2, now = Date.now() } = {}) {
	const today = new Date(now);
	if (monthly) {
		const y = today.getUTCFullYear(), m = today.getUTCMonth();
		return {
			start: isoDay(Date.UTC(y, m - count, 1)),
			end: isoDay(Date.UTC(y, m, 1) - DAY_MS),
			granularity: 'MONTHLY',
		};
	}
	const lastSaturday = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) - (today.getUTCDay() + 1) * DAY_MS;
	return { start: isoDay(lastSaturday - (7 * count - 1) * DAY_MS), end: isoDay(lastSaturday), granularity: 'WEEKLY_SUN_SAT' };
}

/**
 * One page of the request.
 * @param {{genre: string, country: string, contains?: string|null, window: ReturnType<typeof popularityWindow>, offset?: number}} q
 */
export function popularityBody({ genre, country, contains = null, window, offset = 0 }) {
	return {
		timeRange: window,
		filters: [
			{ field: 'genre', operator: 'EQUALS', value: genre },
			{ field: 'countryOrRegion', operator: 'EQUALS', value: country.toUpperCase() },
			...(contains ? [{ field: 'searchTerm', operator: 'CONTAINS', value: contains }] : []),
		],
		pagination: { offset, pageSize: PAGE },
	};
}

/** @typedef {{period: string, term: string, rank: number, inGenre: number, score: number, tier: number}} PopularityRow */

/**
 * An answer's rows, in shipkit's names.
 * @param {any} payload @returns {PopularityRow[]}
 */
export function popularityRows(payload) {
	const rows = payload?.result?.rows;
	if (!Array.isArray(rows)) return [];
	return rows
		.filter((r) => r && typeof r.searchTerm === 'string')
		.map((r) => ({
			period: String(r.week ?? r.month ?? ''),
			term: r.searchTerm,
			rank: num(r.rankInGenre),
			inGenre: num(r.searchPopularityInGenre),
			score: num(r.searchPopularity1to100),
			tier: num(r.searchPopularity1to5),
		}));
}

/** @typedef {PopularityRow & {previousRank: number|null, change: number|null}} Mover */

/**
 * Each term in the latest period, with its rank in the one before. `change` is
 * places climbed (positive rises); null when the term was not on the board.
 * A term that fell off the board is not in the latest period, so it is not here.
 * @param {PopularityRow[]} rows @returns {{latest: string|null, previous: string|null, terms: Mover[]}}
 */
export function movers(rows) {
	const periods = [...new Set(rows.map((r) => r.period))].sort();
	const latest = periods.at(-1) ?? null;
	const previous = periods.at(-2) ?? null;
	const before = new Map(rows.filter((r) => r.period === previous).map((r) => [r.term, r.rank]));
	const terms = rows
		.filter((r) => r.period === latest)
		.map((r) => {
			const previousRank = before.get(r.term) ?? null;
			return { ...r, previousRank, change: previousRank === null ? null : previousRank - r.rank };
		})
		.sort((a, b) => a.rank - b.rank);
	return { latest, previous: previous ?? null, terms };
}

/**
 * Every row for the window, paged. Two weeks of a full board is 1000 rows, so
 * the cap is generous rather than load-bearing.
 * @param {string|number} adAccountId
 * @param {{genre: string, country: string, contains?: string|null, window: ReturnType<typeof popularityWindow>}} q
 * @param {{fetch?: typeof globalThis.fetch, max?: number}} [opts]
 * @returns {Promise<PopularityRow[]>}
 */
export async function pullPopularity(adAccountId, q, { fetch, max = 6000 } = {}) {
	/** @type {PopularityRow[]} */
	const out = [];
	for (let offset = 0; out.length < max; offset += PAGE) {
		const payload = await v1Request(POPULARITY_PATH, { adAccountId, method: 'POST', body: popularityBody({ ...q, offset }), ...(fetch ? { fetch } : {}) });
		const page = popularityRows(payload);
		out.push(...page);
		if (page.length < PAGE) break;
	}
	return out;
}

/**
 * The genre to ask about: `--genre`, else `ads.genre`; refused with the list
 * when neither names one.
 * @param {unknown} flag @param {unknown} configured @returns {string}
 */
export function requireGenre(flag, configured) {
	const raw = flag ?? configured;
	const genre = genreOf(raw);
	if (genre) return genre;
	throw new ShipError(raw ? `"${raw}" is not an Apple Ads popularity genre` : 'ads popularity needs a genre', {
		hint: `pass --genre <g> or set ads.genre in ship.config.json — one of:\n  ${GENRES.join(', ')}\n(App Store names fold in: utilities → PRODUCTIVITY_UTILITIES)`,
	});
}

/** @param {number|null} change @returns {string} */
function arrow(change) {
	if (change === null) return c.cyan('new');
	if (change > 0) return c.green(`▲${change}`);
	if (change < 0) return c.red(`▼${-change}`);
	return c.dim('·');
}

/**
 * The table `ship ads popularity` prints.
 * @param {{genre: string, country: string, contains: string|null, board: ReturnType<typeof movers>, top: number}} view
 */
export function printPopularity({ genre, country, contains, board, top }) {
	const scope = contains ? ` · terms containing "${contains}"` : '';
	heading(`Search term popularity · ${genre} · ${country}${scope}`);
	if (!board.latest) {
		note(contains ? `no term containing "${contains}" is in this genre's top 500` : 'Apple returned no rows for this genre and storefront');
		return;
	}
	note(c.dim(`${board.latest}${board.previous ? ` vs ${board.previous}` : ''} · rank within the genre's top 500`));
	table(board.terms.slice(0, top), [
		{ header: 'rank', get: (r) => r.rank },
		{ header: 'term', get: (r) => r.term },
		{ header: 'move', get: (r) => (board.previous ? arrow(r.change) : '') },
		{ header: 'popularity', get: (r) => r.score },
		{ header: 'tier', get: (r) => `${r.tier}/5` },
	]);
	if (board.previous) {
		const rising = board.terms.filter((t) => (t.change ?? 0) >= 10).length;
		const entered = board.terms.filter((t) => t.change === null).length;
		step(`${board.terms.length} terms · ${rising} up 10+ places · ${entered} new to the board`);
	}
	if (board.terms.length > top) note(c.dim(`${board.terms.length - top} more — --top ${board.terms.length}, or --json`));
}
