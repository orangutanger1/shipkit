// An in-memory Apple Ads Platform API v1, for tests. It answers the routes
// shipkit calls with the envelopes the live service was observed to use
// (`{result, pagination}` for a query, `{result: {rows}}` for a report,
// `{result: [{correlationId, success, result}]}` for a bulk write) and records
// every request, so a test can seed an account, run a command against it, and
// assert on what was sent rather than on how a fake binary was spelled.
//
// Filtering is deliberately small: `EQUALS`, `IN` and `IS_NULL` on top-level
// fields, which is everything shipkit sends. A filter on a field a row does not
// carry matches nothing, as Apple's does.

const BASE = 'https://api.ads.apple.com/v1/';

/** @typedef {Record<string, any>} Obj */
/**
 * @typedef {{
 *   campaigns: Obj[], adGroups: Obj[], keywords: Obj[], negatives: Obj[],
 *   creatives: Obj[], ads: Obj[], productPages: Obj[],
 *   reports: {campaign: Obj[], 'ad-group': Obj[], keyword: Obj[], 'search-term': Obj[]},
 *   me: Obj|null, acls: Obj[],
 *   fail: Record<string, {status: number, body?: unknown}>,
 *   answers: Record<string, unknown>,
 *   nextId: number,
 *   eligibilities?: Obj[],
 * }} AdsState
 */

/** The collection a resource path names. */
const COLLECTIONS = {
	campaigns: 'campaigns', adgroups: 'adGroups', keywords: 'keywords', 'negative-keywords': 'negatives',
	creatives: 'creatives', ads: 'ads', 'product-pages': 'productPages',
};
const PLACEMENTS = ['APPSTORE_SEARCH_RESULTS', 'APPSTORE_SEARCH_TAB', 'APPSTORE_TODAY_TAB', 'APPSTORE_PRODUCT_PAGES'];
const REPORT_LEVELS = { campaigns: 'campaign', adgroups: 'ad-group', keywords: 'keyword', searchterms: 'search-term' };

/** @param {Obj} row @param {{field: string, operator: string, value: unknown}} f */
function passes(row, f) {
	const have = row[f.field];
	if (f.operator === 'IS_NULL') return have === undefined || have === null;
	if (have === undefined) return false;
	if (f.operator === 'IN') return /** @type {unknown[]} */ (f.value).map(String).includes(String(have));
	return String(have) === String(Array.isArray(f.value) ? f.value[0] : f.value);
}

/** @param {Obj[]} rows @param {Obj} body */
function page(rows, body) {
	const filtered = rows.filter((r) => (body?.filters ?? []).every((/** @type {any} */ f) => passes(r, f)));
	const { offset = 0, pageSize = 1000 } = body?.pagination ?? {};
	const slice = filtered.slice(offset, offset + pageSize);
	return { result: slice, pagination: { offset, pageSize: slice.length, totalCount: filtered.length } };
}

/**
 * A report row's filterable view: its metadata, with a campaign row's own id
 * readable as `campaignId` the way Apple's filter reads it. Unlike a `/query`,
 * a report row that does not carry a filtered field is kept — so a test can
 * write the id-less rows a degraded report would carry.
 * @param {string} level @param {Obj} row
 */
function reportView(level, row) {
	const m = row.metadata ?? {};
	return level === 'campaign' ? { ...m, campaignId: m.campaignId ?? m.id } : m;
}

/** @param {Obj} view @param {{field: string, operator: string, value: unknown}} f */
const reportPasses = (view, f) => view[f.field] === undefined || passes(view, f);

/**
 * @param {Partial<AdsState>} [seed]
 * @returns {{state: AdsState, calls: {method: string, path: string, body: any, headers: Obj}[], fetch: (url: string|URL, init?: Obj) => Promise<Response>, handles: (url: string|URL) => boolean, writes: () => {method: string, path: string, body: any}[]}}
 */
export function fakeAds(given = {}) {
	// A copy, so one seed can open several accounts without their writes leaking.
	const seed = structuredClone(given);
	/** @type {AdsState} */
	const state = {
		campaigns: [], adGroups: [], keywords: [], negatives: [], creatives: [], ads: [], productPages: [],
		reports: { campaign: [], 'ad-group': [], keyword: [], 'search-term': [] },
		me: { userId: 7, orgId: 1 }, acls: [], fail: {}, answers: {}, nextId: 900,
		...seed,
	};
	state.reports = { campaign: [], 'ad-group': [], keyword: [], 'search-term': [], ...(seed.reports ?? {}) };
	/** @type {{method: string, path: string, body: any, headers: Obj}[]} */
	const calls = [];

	/** @param {unknown} body @param {number} [status] */
	const reply = (body, status = 200) =>
		new Response(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

	/** @param {string} method @param {string} path @param {any} body */
	function route(method, path, body) {
		const key = `${method} ${path}`;
		const failure = state.fail[key] ?? state.fail[path];
		if (failure) return reply(failure.body ?? { error: { errors: [{ messageCode: 'FAKE', message: `${key} refused` }] } }, failure.status);
		if (key in state.answers) return reply(state.answers[key]);
		if (path === 'me') return reply({ result: state.me });
		if (path === 'acls') return reply({ result: { acls: state.acls } });

		const report = /^reports\/apps\/([a-z]+)\/query$/.exec(path);
		if (report && method === 'POST') {
			const level = REPORT_LEVELS[/** @type {keyof typeof REPORT_LEVELS} */ (report[1])];
			const rows = state.reports[/** @type {keyof AdsState['reports']} */ (level)] ?? [];
			const filtered = rows.filter((r) => (body?.filters ?? []).every((/** @type {any} */ f) => reportPasses(reportView(level, r), f)));
			const { offset = 0, pageSize = 1000 } = body?.pagination ?? {};
			return reply({ result: { rows: filtered.slice(offset, offset + pageSize) }, pagination: { offset, pageSize, totalCount: filtered.length } });
		}

		if (path === 'eligibilities/apps/query' && method === 'POST') {
			// Unseeded, the app may serve everywhere in the US — the storefront every plan here targets.
			const adamId = body?.filters?.find((/** @type {any} */ f) => f.field === 'adamId')?.value;
			const rows = state.eligibilities ?? PLACEMENTS.map((supplyPlacement) => ({ adamId, supplyPlacement, countryOrRegion: 'US', deviceClass: 'IPHONE', state: 'ELIGIBLE' }));
			return reply(page(rows, body));
		}

		const bulk = /^(keywords|negative-keywords)\/bulk-(create|update)$/.exec(path);
		if (bulk && method === 'POST') {
			const list = state[COLLECTIONS[/** @type {'keywords'} */ (bulk[1])]];
			const result = (body?.items ?? []).map((/** @type {any} */ item) => {
				if (bulk[2] === 'create') {
					const made = { id: state.nextId++, status: 'ENABLED', ...item.data };
					list.push(made);
					return { correlationId: item.correlationId, operation: 'CREATE', success: true, result: made };
				}
				const row = list.find((r) => String(r.id) === String(item.data.id));
				if (!row) return { correlationId: item.correlationId, operation: 'UPDATE', success: false, errors: [{ messageCode: 'NOT_FOUND', message: `no keyword ${item.data.id}` }] };
				const { id: _id, ...changes } = item.data;
				Object.assign(row, changes);
				return { correlationId: item.correlationId, operation: 'UPDATE', success: true, result: row };
			});
			return reply({ result });
		}

		const [resource, rest] = path.split('/');
		const name = COLLECTIONS[/** @type {keyof typeof COLLECTIONS} */ (resource)];
		if (!name) return reply('<html>503 Service Temporarily Unavailable</html>', 503);
		const list = state[/** @type {'campaigns'} */ (name)];
		if (rest === 'query' && method === 'POST') return reply(page(list, body));
		if (rest === undefined && method === 'POST') {
			const made = { id: state.nextId++, ...body };
			list.push(made);
			return reply({ result: made });
		}
		const row = list.find((r) => String(r.id) === rest);
		if (!row) return reply({ error: { errors: [{ messageCode: 'NOT_FOUND', message: `${path} not found` }] } }, 404);
		if (method === 'PUT') Object.assign(row, body);
		return reply({ result: row });
	}

	/** @param {string|URL} url */
	const handles = (url) => String(url).startsWith(BASE);

	/** @param {string|URL} url @param {Obj} [init] */
	async function fetch(url, init = {}) {
		const path = String(url).slice(BASE.length);
		const method = init.method ?? 'GET';
		const body = init.body ? JSON.parse(init.body) : null;
		calls.push({ method, path, body, headers: init.headers ?? {} });
		return route(method, path, body);
	}

	const writes = () => calls.filter((c) => c.method !== 'GET' && !c.path.endsWith('/query'));
	return { state, calls, fetch, handles, writes };
}

/**
 * A report row as v1 shapes one: `metadata` beside `totalMetrics`.
 * @param {Obj} metadata
 * @param {{spend?: number, taps?: number, installs?: number, tapInstalls?: number, impressions?: number, currency?: string}} [m]
 */
export const v1ReportRow = (metadata, { spend = 10, taps = 20, installs = 5, tapInstalls = installs, impressions = 1000, currency = 'USD' } = {}) => ({
	metadata,
	totalMetrics: { localSpend: { amount: String(spend), currency }, impressions, taps, tapInstalls, totalInstalls: installs },
});

/** A campaign as `POST /v1/campaigns/query` returns one. @param {number} id @param {string} name @param {Obj} [extra] */
export const v1Campaign = (id, name, extra = {}) => ({
	id, name, adAccountId: 555, status: 'ENABLED', displayStatus: 'RUNNING', deleted: false,
	promotedObjectId: '111', promotedObjectType: 'APPSTORE_APP',
	dailyBudget: { value: { amount: '5.00', currency: 'USD' } },
	targeting: { countryOrRegion: { include: ['US'] }, supplyPlacement: { include: ['APPSTORE_SEARCH_RESULTS'] } },
	modificationTime: '2026-01-01T00:00:00.000', ...extra,
});

/** @param {number} id @param {number} campaignId @param {string} name @param {number} [bid] @param {Obj} [extra] */
export const v1AdGroup = (id, campaignId, name, bid = 0.6, extra = {}) => ({
	id, campaignId, name, status: 'ENABLED', pricingModel: 'CPT', automatedKeywordsOptIn: false, deleted: false,
	bidStrategy: { bidStrategyType: 'MANUAL_CPT', bidStrategyGoal: 'TAP', bid: { amount: bid.toFixed(2), currency: 'USD' } },
	modificationTime: '2026-01-01T00:00:00.000', ...extra,
});

/** Its campaign defaults to 1, the campaign every fixture account leads with. @param {number} id @param {number} adGroupId @param {string} text @param {string} matchType @param {number} [bid] @param {Obj} [extra] */
export const v1Keyword = (id, adGroupId, text, matchType, bid = 0.6, extra = {}) => ({
	id, campaignId: 1, adGroupId, text, matchType, status: 'ENABLED', deleted: false,
	bid: { amount: bid.toFixed(2), currency: 'USD' }, modificationTime: '2026-01-01T00:00:00.000', ...extra,
});
