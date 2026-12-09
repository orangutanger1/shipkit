// Apple Ads Platform API v1 — the pure half: URLs, request bodies, and the
// shapes that come back. No I/O, so every rule here is unit-testable offline
// and the HTTP layer in ads-http.mjs stays thin enough to read in one sitting.
//
// Everything encoded here was verified against a live ad account rather than
// read off the preview guide, which is wrong in four places. The ones that cost
// the most time, kept as comments where they bite:
//   · the path is `adgroups`, not `ad-groups` — the hyphen 503s;
//   · a filter carries `value`, singular, and `campaignId` demands EQUALS;
//   · a campaign's geo and placement moved inside `targeting`;
//   · `dailyBudget` gained a `value` level the guide does not show.
import { num } from './fmt.mjs';

/** @typedef {import('./util.mjs').Json} Json */
/** @typedef {import('./util.mjs').JsonObject} JsonObject */
/** @typedef {{field: string, operator: string, value: Json}} Filter */

export const V1_BASE = 'https://api.ads.apple.com/v1/';

/** Resource paths, so a hyphen typo is one edit rather than a 503 hunt. */
export const PATHS = {
	me: 'me',
	acls: 'acls',
	campaigns: 'campaigns/query',
	adGroups: 'adgroups/query',
	keywords: 'keywords/query',
	// Hyphenated, unlike `adgroups`: `negativekeywords/query` 503s. Verified live
	// 2026-12-08 — the earlier spelling here was never exercised and was wrong.
	negativeKeywords: 'negative-keywords/query',
	creatives: 'creatives/query',
	ads: 'ads/query',
	productPages: 'product-pages/query',
	keywordSuggestions: 'suggestions/keywords/query',
};

/** Write paths. Singletons are `POST <path>` / `PUT <path>/{id}`; keywords go in bulk. */
export const WRITES = {
	campaigns: 'campaigns',
	adGroups: 'adgroups',
	creatives: 'creatives',
	ads: 'ads',
	keywordsCreate: 'keywords/bulk-create',
	keywordsUpdate: 'keywords/bulk-update',
	negativesCreate: 'negative-keywords/bulk-create',
};

/**
 * Performance reports, by the level names `ship ads report --level` takes.
 * Published by Apple after the September probe that found none; verified live
 * against org 23259140 on 2026-12-08. Every level but `campaign` refuses a
 * request without a `campaignId EQUALS` filter.
 */
export const REPORTS = {
	campaign: 'reports/apps/campaigns/query',
	'ad-group': 'reports/apps/adgroups/query',
	keyword: 'reports/apps/keywords/query',
	'search-term': 'reports/apps/searchterms/query',
};

/**
 * The bottom of Apple's popularity axis. It is documented as 0-100 and is in
 * practice 5-100: across 426 live rows nothing came back below 5, and a term
 * Apple has no demand data for is echoed back at exactly 5. A real 5 and an
 * unknown are therefore indistinguishable, which is why callers drop the floor
 * rather than record it as measured demand.
 */
export const POPULARITY_FLOOR = 5;

/** @param {Json|undefined} v @returns {v is JsonObject} */
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** @param {Json|undefined} v @returns {JsonObject} */
const asObj = (v) => (isObj(v) ? v : {});

/**
 * A filter clause. `value` is singular — `values` is rejected outright, which
 * is the single most expensive difference from the v5 selector grammar.
 * @type {(field: string, value: Json, operator?: string) => Filter}
 */
export const filter = (field, value, operator = 'EQUALS') => ({ field, operator, value });

/**
 * A `/query` request body. Parent ids are filters now, not path segments.
 * A sort clause is `{field, order}` — v5's `sortOrder` is not the v1 spelling.
 * @type {(opts?: {filters?: Filter[], sorting?: {field: string, order?: string}[], pageSize?: number, offset?: number}) => JsonObject}
 */
export function queryBody({ filters = [], sorting, pageSize, offset } = {}) {
	return {
		...(filters.length ? { filters } : {}),
		...(sorting?.length ? { sorting: sorting.map((s) => ({ field: s.field, order: s.order ?? 'ASC' })) } : {}),
		...(pageSize === undefined && offset === undefined ? {} : { pagination: { pageSize: pageSize ?? 100, offset: offset ?? 0 } }),
	};
}

/**
 * Every page of a `/query`, as offset arithmetic. `fetchPage` is handed the
 * body and answers `{rows, pageSize, offset}`; injected so the paging rule is
 * testable without a network.
 * @type {(fetchPage: (body: JsonObject) => Promise<{rows: Json[], pageSize: number}>, opts?: {filters?: Filter[], pageSize?: number, max?: number}) => Promise<Json[]>}
 */
export async function queryAll(fetchPage, { filters = [], pageSize = 100, max = 10000 } = {}) {
	/** @type {Json[]} */
	const out = [];
	for (let offset = 0; out.length < max; offset += pageSize) {
		const page = await fetchPage(queryBody({ filters, pageSize, offset }));
		out.push(...page.rows);
		// A short page is the last page; Apple echoes the count it actually served.
		if (page.rows.length < pageSize) break;
	}
	return out;
}

/** The rows a v1 answer carries. `result` is a bare array on every query.
 * @type {(payload: Json|undefined) => Json[]}
 */
export function rowsOfV1(payload) {
	const result = asObj(payload).result;
	if (Array.isArray(result)) return result;
	return result === undefined || result === null ? [] : [result];
}

/** @type {(payload: Json|undefined) => {pageSize: number, offset: number}} */
export function paginationOfV1(payload) {
	const page = asObj(asObj(payload).pagination);
	return { pageSize: num(/** @type {any} */ (page.pageSize)), offset: num(/** @type {any} */ (page.offset)) };
}

/** One `details[]`/`errors[]` entry as a line. Named so c8 registers it.
 * @type {(d: Json) => string}
 */
function detailLine(d) {
	const row = asObj(d);
	const field = asObj(row.info).field ?? row.field;
	return `${row.code ?? row.messageCode ?? ''} ${row.message ?? ''}${field ? ` [${field}]` : ''}`.trim();
}

/**
 * The message behind a failed call. Two error shapes reach here and both are
 * read: `{error:{details}}` is v1 rejecting a body field by field, and
 * `{error:{errors}}` is the shape v1 answers auth and lookup failures with —
 * captured live on 2026-09-05, a 401 from `GET /v1/me`. It was previously read
 * as proof the legacy v5 service had answered; see {@link errorTextV1}'s
 * callers for why that reading is gone.
 * @type {(payload: Json|undefined, status?: number) => string}
 */
export function errorTextV1(payload, status) {
	const err = asObj(asObj(payload).error);
	const details = Array.isArray(err.details) ? err.details : Array.isArray(err.errors) ? err.errors : [];
	const lines = details.map(detailLine);
	const head = String(err.code ?? err.message ?? (status ? `HTTP ${status}` : 'request failed'));
	return lines.length ? `${head}: ${lines.join('; ')}` : head;
}

/**
 * Apple's money, from either nesting: keywords answer `{amount, currency}`,
 * campaign budgets answer `{value: {amount, currency}}`.
 * @type {(v: Json|undefined) => {amount: number, currency: string}}
 */
export function moneyOfV1(v) {
	const outer = asObj(v);
	const inner = isObj(outer.value) ? outer.value : outer;
	return { amount: num(/** @type {any} */ (inner.amount)), currency: String(inner.currency ?? 'USD') };
}

/** @type {(n: Json|undefined, currency?: string) => {amount: string, currency: string}} */
export const amountV1 = (n, currency = 'USD') => ({ amount: num(/** @type {any} */ (n)).toFixed(2), currency });

/**
 * v1 timestamps come back without a zone — `2026-08-23T18:28:09.044`. Reading
 * one as local time drifts every modification-time comparison by the host's
 * offset, so the missing `Z` is added rather than assumed.
 * @type {(v: Json|undefined) => string|null}
 */
export function v1Time(v) {
	const s = String(v ?? '').trim();
	if (!s) return null;
	return /(Z|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s}Z`;
}

/**
 * A timestamp as v1 writes it: UTC, millisecond precision, no zone suffix —
 * the same shape every v1 read returns. Unparseable input passes through so
 * Apple, not this function, names what is wrong with it.
 * @type {(v: Json|undefined) => string|undefined}
 */
export function timeOutV1(v) {
	if (v === undefined || v === null || v === '') return undefined;
	const d = new Date(String(v));
	return Number.isNaN(d.getTime()) ? String(v) : d.toISOString().slice(0, 23);
}

/**
 * A planned campaign as v1 wants it. Geo and placement live inside `targeting`
 * now; `promotedObjectId` replaces `adamId` and cannot be changed after create;
 * `bidStrategy` is required on create — `MANUAL_CPT` pairs with goal `TAP`.
 * @type {(cp: any, adamId: string|number, currency: string) => JsonObject}
 */
export function campaignBodyV1(cp, adamId, currency) {
	const startTime = timeOutV1(cp.startTime), endTime = timeOutV1(cp.endTime);
	return {
		name: cp.name,
		promotedObjectId: String(adamId),
		promotedObjectType: 'APPSTORE_APP',
		dailyBudget: { value: amountV1(cp.dailyBudget, currency) },
		targeting: {
			countryOrRegion: { include: cp.countriesOrRegions ?? [] },
			supplyPlacement: { include: cp.supplySources ?? ['APPSTORE_SEARCH_RESULTS'] },
		},
		bidStrategy: { bidStrategyType: 'MANUAL_CPT', bidStrategyGoal: 'TAP' },
		billingEvent: cp.billingEvent ?? 'TAPS',
		...(startTime ? { startTime } : {}),
		...(endTime ? { endTime } : {}),
		status: cp.status ?? 'ENABLED',
	};
}

/**
 * The subset of a campaign body an update carries. The promoted object, billing
 * event and start are immutable; placement is left alone because a narrowed
 * placement cannot be widened again; the bid strategy is not ours to change.
 * @type {(cp: any, adamId: string|number, currency: string) => JsonObject}
 */
export function campaignUpdateV1(cp, adamId, currency) {
	const { promotedObjectId: _p, promotedObjectType: _t, billingEvent: _b, startTime: _s, bidStrategy: _x, targeting, ...rest } = campaignBodyV1(cp, adamId, currency);
	return { ...rest, targeting: { countryOrRegion: asObj(targeting).countryOrRegion ?? { include: [] } } };
}

/**
 * `pricingModel` is back and required — `CPT` for tap billing — and the bid
 * moved into `bidStrategy`. `campaignId` is the parent, set once at create.
 * @type {(spec: any, currency: string, campaignId?: Json) => JsonObject}
 */
export function adGroupBodyV1(spec, currency, campaignId) {
	const startTime = timeOutV1(spec.startTime ?? new Date().toISOString()), endTime = timeOutV1(spec.endTime);
	return {
		name: spec.name,
		...(campaignId === undefined ? {} : { campaignId: Number(campaignId) }),
		pricingModel: 'CPT',
		bidStrategy: { bid: amountV1(spec.defaultBidAmount, currency), bidStrategyGoal: 'TAP', bidStrategyType: 'MANUAL_CPT' },
		automatedKeywordsOptIn: Boolean(spec.automatedKeywordsOptIn),
		...(startTime ? { startTime } : {}),
		...(endTime ? { endTime } : {}),
		status: spec.status ?? 'ENABLED',
	};
}

/** An ad group update: the create body less what is fixed at create.
 * @type {(spec: any, currency: string) => JsonObject}
 */
export function adGroupUpdateV1(spec, currency) {
	const { pricingModel: _p, startTime: _s, ...rest } = adGroupBodyV1(spec, currency);
	return rest;
}

/**
 * A keyword's bid is plain `bid` — `bidStrategy.bid` is the ad-group spelling
 * and is rejected here. `ACTIVE` became `ENABLED`.
 * @type {(k: any, adGroupId: Json, currency: string) => JsonObject}
 */
export function keywordBodyV1(k, adGroupId, currency) {
	const bid = k.bid ?? k.bidAmount;
	return {
		...(k.id ? { id: k.id } : { adGroupId, text: k.text, matchType: k.matchType }),
		...(bid === undefined ? {} : { bid: amountV1(bid, currency) }),
		status: k.status === 'ACTIVE' ? 'ENABLED' : (k.status ?? 'ENABLED'),
	};
}

/** A campaign-level negative: `campaignId` set, `adGroupId` omitted.
 * @type {(k: {text: Json, matchType: Json}, campaignId: Json) => JsonObject}
 */
export const negativeBodyV1 = (k, campaignId) => ({ campaignId: Number(campaignId), text: k.text, matchType: k.matchType, status: 'ENABLED' });

/**
 * A bulk request: each item wraps its object in `data` beside a `correlationId`
 * that the per-item results echo. All-or-nothing — `allowPartialSuccess` is left
 * off so a half-applied plan never has to be reasoned about.
 * @type {(items: JsonObject[]) => JsonObject}
 */
export const bulkBody = (items) => ({ items: items.map((data, correlationId) => ({ correlationId, data })) });

/**
 * The per-item results of a bulk answer, split. A rejected batch can still come
 * back 200 with `success: false` items, so a caller must look, not assume.
 * @type {(payload: Json|undefined) => {ok: JsonObject[], failed: string[]}}
 */
export function bulkResults(payload) {
	/** @type {JsonObject[]} */
	const ok = [];
	/** @type {string[]} */
	const failed = [];
	for (const item of rowsOfV1(payload).map(asObj)) {
		if (item.success === false) failed.push(`#${String(item.correlationId ?? '?')} ${errorTextV1({ error: asObj(item.error ?? { errors: item.errors ?? [] }) })}`);
		else ok.push(asObj(item.result ?? item));
	}
	return { ok, failed };
}

/**
 * A creative is its own entity in v1: the ad references `creativeId` instead of
 * carrying `creativeType` and `productPageId` itself.
 * @type {(name: Json, adamId: string|number, productPageId?: Json) => JsonObject}
 */
export function creativeBodyV1(name, adamId, productPageId) {
	return {
		name,
		creativeType: productPageId ? 'CUSTOM_PRODUCT_PAGE' : 'DEFAULT_PRODUCT_PAGE',
		creativeSpec: {},
		destination: {
			destinationType: 'APP_STORE_PRODUCT_PAGE',
			parameters: { adamId: String(adamId), ...(productPageId ? { productPageId: String(productPageId) } : {}) },
		},
	};
}

/** @type {(d: Date) => string} */
const ymd = (d) => d.toISOString().slice(0, 10);

/**
 * A report request. No `granularity`, so every row answers with `totalMetrics`
 * for the whole window — the only figure a caller here reads. `ORTZ` because
 * the search-term report accepts nothing else, and one zone across levels keeps
 * their totals comparable. A missing window means the last 30 days.
 * @type {(opts?: {from?: string, to?: string, filters?: Filter[], offset?: number, pageSize?: number, now?: Date}) => JsonObject}
 */
export function reportBodyV1({ from, to, filters = [], offset = 0, pageSize = 1000, now = new Date() } = {}) {
	const end = to || ymd(now);
	const start = from || ymd(new Date(Date.parse(`${end}T00:00:00Z`) - 29 * 86_400_000));
	return {
		timeRange: { start, end, timeZone: 'ORTZ' },
		...(filters.length ? { filters } : {}),
		sorting: [{ field: 'localSpend', order: 'DESC' }],
		pagination: { offset, pageSize },
	};
}

/**
 * Whether each campaign is actually serving, from v1's system status — what
 * `ship status` shows beside the spend. Verified live 2026-12-08: `systemStatus`
 * is RUNNING or NOT_RUNNING; `systemStatusReasons` says why one stopped
 * (`PAUSED_BY_USER`, …); `systemStatusLimitingReasons` says what throttles one
 * that runs. Stopped campaigns are grouped by reason, limited ones named.
 * @param {Json[]} rows
 * @returns {{total: number, running: number, stopped: Record<string, number>, limited: {name: string, reasons: string[]}[]}}
 */
export function campaignHealth(rows) {
	/** @type {Record<string, number>} */
	const stopped = {};
	/** @type {{name: string, reasons: string[]}[]} */
	const limited = [];
	let running = 0;
	for (const row of rows) {
		const r = asObj(row);
		const why = (/** @type {string} */ key) => (Array.isArray(r[key]) ? r[key].map(String) : []);
		if (r.systemStatus === 'RUNNING') {
			running += 1;
			const limits = why('systemStatusLimitingReasons');
			if (limits.length) limited.push({ name: String(r.name ?? r.id ?? ''), reasons: limits });
			continue;
		}
		const reasons = why('systemStatusReasons');
		for (const reason of reasons.length ? reasons : ['UNKNOWN']) stopped[reason] = (stopped[reason] ?? 0) + 1;
	}
	return { total: rows.length, running, stopped, limited };
}

/** A report answer's rows: `result.rows`, not the bare `result` array of a `/query`.
 * @type {(payload: Json|undefined) => JsonObject[]}
 */
export function reportRowsV1(payload) {
	const rows = asObj(asObj(payload).result).rows;
	return Array.isArray(rows) ? rows.map(asObj) : [];
}

/**
 * v1 rows seen through the field names the rest of shipkit already reads —
 * `dailyBudgetAmount`, `countriesOrRegions`, `defaultBidAmount`, `bidAmount` —
 * with the v1 originals kept alongside. A keyword's `ENABLED` reads as `ACTIVE`,
 * the status every synced plan has already stamped, so a cutover is not a diff.
 * @type {(row: Json|undefined) => JsonObject}
 */
export function campaignRowV1(row) {
	const r = asObj(row), targeting = asObj(r.targeting);
	// Apple's own amount string, untouched: `5.00` stays `5.00` in a table.
	const budget = isObj(r.dailyBudget) ? asObj(isObj(r.dailyBudget.value) ? r.dailyBudget.value : r.dailyBudget) : null;
	return {
		...r,
		...(budget ? { dailyBudgetAmount: budget } : {}),
		countriesOrRegions: asObj(targeting.countryOrRegion).include ?? [],
		supplySources: asObj(targeting.supplyPlacement).include ?? [],
		adamId: r.promotedObjectId ?? null,
		modificationTime: v1Time(r.modificationTime),
	};
}

/** @type {(row: Json|undefined) => JsonObject} */
export function adGroupRowV1(row) {
	const r = asObj(row);
	return { ...r, defaultBidAmount: asObj(r.bidStrategy).bid ?? null, modificationTime: v1Time(r.modificationTime) };
}

/** Keywords and negatives alike. @type {(row: Json|undefined) => JsonObject} */
export function keywordRowV1(row) {
	const r = asObj(row);
	return { ...r, bidAmount: r.bid ?? null, status: r.status === 'ENABLED' ? 'ACTIVE' : (r.status ?? null), modificationTime: v1Time(r.modificationTime) };
}

/** @type {(row: Json|undefined) => any} */
export function normaliseCampaignV1(row) {
	const r = asObj(row);
	const targeting = asObj(r.targeting);
	return {
		id: r.id === undefined || r.id === null ? null : String(r.id),
		name: r.name === undefined ? null : String(r.name),
		status: r.status ?? null,
		displayStatus: r.displayStatus ?? null,
		dailyBudget: moneyOfV1(r.dailyBudget).amount,
		countriesOrRegions: asObj(targeting.countryOrRegion).include ?? [],
		supplyPlacement: asObj(targeting.supplyPlacement).include ?? [],
		// Why a campaign is not serving — v5 never returned this. See backlog 6.
		limitingReasons: Array.isArray(r.systemStatusLimitingReasons) ? r.systemStatusLimitingReasons : [],
		modificationTime: v1Time(r.modificationTime),
		adGroups: [],
		negativeKeywords: [],
	};
}

/** @type {(row: Json|undefined) => any} */
export function normaliseAdGroupV1(row) {
	const r = asObj(row);
	return {
		id: r.id === undefined || r.id === null ? null : String(r.id),
		campaignId: r.campaignId === undefined || r.campaignId === null ? null : String(r.campaignId),
		name: r.name === undefined ? null : String(r.name),
		status: r.status ?? null,
		displayStatus: r.displayStatus ?? null,
		defaultBidAmount: moneyOfV1(asObj(r.bidStrategy).bid).amount,
		automatedKeywordsOptIn: Boolean(r.automatedKeywordsOptIn),
		modificationTime: v1Time(r.modificationTime),
		keywords: [],
	};
}

/** @type {(row: Json|undefined) => any} */
export function normaliseKeywordV1(row) {
	const r = asObj(row);
	return {
		id: r.id === undefined || r.id === null ? null : String(r.id),
		adGroupId: r.adGroupId === undefined || r.adGroupId === null ? null : String(r.adGroupId),
		text: r.text === undefined ? null : String(r.text),
		matchType: r.matchType ?? null,
		status: r.status ?? null,
		bidAmount: moneyOfV1(r.bid).amount,
		modificationTime: v1Time(r.modificationTime),
	};
}

/**
 * A keyword-suggestions request. Three things this endpoint does that no other
 * `/query` does, all found the hard way against a live account:
 *   · every filter `value` is an **array**, even under `EQUALS` — a scalar is
 *     rejected as "Request body is not readable", which names no field;
 *   · `promotedObjectId` and `promotedObjectType` are required, and the app
 *     must belong to this ad account or Apple answers "App not found";
 *   · `terms` accepts an array but honours only the **first** entry, silently.
 *     One term per call is the contract, not an optimisation choice.
 * @type {(opts: {adamId: string|number, term?: string, countries?: string[], pageSize?: number, offset?: number}) => JsonObject}
 */
export function suggestionsBody({ adamId, term, countries = [], pageSize = 100, offset = 0 }) {
	return {
		filters: [
			filter('promotedObjectId', [String(adamId)]),
			filter('promotedObjectType', ['APPSTORE_APP']),
			...(term ? [filter('terms', [term], 'IN')] : []),
			...(countries.length ? [filter('countriesOrRegions', countries, 'IN')] : []),
		],
		pagination: { pageSize, offset },
	};
}

/** One suggestion row. Named so c8's fnMap registers it — see the CRAP rule.
 * @type {(row: Json) => {text: string, popularity: number}|null}
 */
function suggestionRow(row) {
	const r = asObj(row);
	const text = String(r.text ?? '').trim();
	const popularity = Number(r.popularity);
	return text && Number.isFinite(popularity) ? { text, popularity } : null;
}

/**
 * The `{text, popularity}` pairs behind a suggestions answer. The seed term is
 * always among them; the rest are Apple's expansion of it, and they carry real
 * popularity for terms we never asked about.
 * @type {(payload: Json|undefined) => {text: string, popularity: number}[]}
 */
export function suggestionRows(payload) {
	return /** @type {{text: string, popularity: number}[]} */ (rowsOfV1(payload).map(suggestionRow).filter(Boolean));
}
