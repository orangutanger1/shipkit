// Apple Ads client: report pulling and the object CRUD `sync`/`applyMining`
// drive, over the Apple Ads Platform API v1. Credential resolution lives in
// ads-auth.mjs; the apply engine lives in ads-apply.mjs; the wire grammar lives
// in ads-v1.mjs and the HTTP in ads-http.mjs.
//
// This used to be Campaign Management API v5 through `asc`, which Apple turns
// off on 2027-01-26. Every export keeps its v5-era signature and row shape —
// rows pass through the adapters in ads-v1.mjs — so the commands, the
// reconciler and every synced plan on disk carry over without a diff.
import { ShipError, note, warn } from '../log.mjs';
import { num, round2 } from './fmt.mjs';
import { DAY_MS, isoDay } from './dates.mjs';
import { metric } from './asc-report.mjs';
import { normaliseAdGroup, normaliseCampaign, normaliseKeyword } from './asa.mjs';
import { v1Bulk, v1Query, v1Report, v1Request, v1Write } from './ads-http.mjs';
import {
	PATHS, REPORTS, WRITES, adGroupBodyV1, adGroupRowV1, adGroupUpdateV1, campaignBodyV1, campaignRowV1,
	campaignUpdateV1, creativeBodyV1, filter, keywordBodyV1, keywordRowV1, negativeBodyV1, rowsOfV1,
} from './ads-v1.mjs';

/** @typedef {import('./util.mjs').Json} Json */
/** @typedef {import('./util.mjs').JsonObject} JsonObject */
/** @typedef {import('./util.mjs').JsonArray} JsonArray */
/** Every JSON scalar, i.e. exactly what `num` coerces. */
/** @typedef {string|number|boolean|null} Num */
/**
 * Apple's money object: `{amount, currency}` on budgets, bids and spend.
 * @typedef {JsonObject & {amount?: Json, currency?: Json}} MoneyRow
 */
/**
 * Anything Apple answers with, viewed as a row: list rows and mutation answers
 * share one loose view whose fields are all optional and as loose as the
 * payload allows.
 * @typedef {JsonObject & {
 *   localSpend?: MoneyRow,
 *   campaignId?: Json, adGroupId?: Json, keywordId?: Json,
 *   campaignStatus?: Json, adGroupStatus?: Json, keywordStatus?: Json,
 *   status?: Json, name?: Json, id?: Json, other?: Json, text?: Json,
 *   matchType?: Json, bidAmount?: MoneyRow, dailyBudgetAmount?: MoneyRow,
 *   servingStatus?: Json, productPageId?: Json, countriesOrRegions?: JsonArray,
 *   defaultBidAmount?: Json,
 * }} Row
 */
/**
 * One flattened performance row: what `pullReport` yields and every report
 * view, snapshot and CPT derivation consumes.
 * @typedef {{
 *   level: string, name: Json,
 *   campaignId: Json, adGroupId: Json, keywordId: Json, status: Json,
 *   impressions: number, taps: number, installs: number, spend: number,
 *   currency: Json, cpi: number|null, cpt: number|null, ttr: number,
 *   conversionRate: number,
 * }} MetricRow
 */
/**
 * A keyword as the plan lists it and as this client pushes it: `text`/`bid`
 * for creates, `id`/`status` for updates, either for both.
 * @typedef {{text?: Json, matchType?: Json, bid?: Num, bidAmount?: Num, id?: Json, status?: Json}} KeywordInput
 */
/**
 * One observed account object: what `readAccount` returns, `snapshot` writes
 * and `reconcile` reads.
 * @typedef {{
 *   id: string|null, name: string|null, status: string|null, displayStatus: string|null,
 *   dailyBudget: number|null, countriesOrRegions: Json, modificationTime: string|null,
 *   adGroups: SnapshotAdGroup[], negativeKeywords: SnapshotKeyword[],
 *   performance?: MetricRow,
 * }} SnapshotCampaign
 */
/** @typedef {{id: string|null, name: string|null, status: string|null, displayStatus: string|null, defaultBidAmount: number|null, automatedKeywordsOptIn: boolean, modificationTime: string|null, keywords: SnapshotKeyword[], performance?: MetricRow}} SnapshotAdGroup */
/** @typedef {{id: string|null, text: string|null, matchType: string|null, status: string|null, bidAmount: number|null, modificationTime: string|null, performance?: MetricRow}} SnapshotKeyword */

/** @param {Json|undefined} v @returns {v is Row} */
const isRow = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** @param {Json|undefined} v @returns {Row} */
const asRow = (v) => (isRow(v) ? v : {});
/** @param {string} org */
const ctxOf = (org) => ({ adAccountId: org });

/** @typedef {{path: string, scoped: boolean, label: (m: Row) => Json, ids: (m: Row) => {campaignId: Json, adGroupId: Json, keywordId: Json}}} ReportLevelSpec */
/** @type {Record<string, ReportLevelSpec>} */
export const LEVELS = {
	campaign: {
		path: REPORTS.campaign, scoped: false, label: (m) => m.name ?? '(unnamed)',
		ids: (m) => ({ campaignId: m.id ?? null, adGroupId: null, keywordId: null }),
	},
	'ad-group': {
		path: REPORTS['ad-group'], scoped: true, label: (m) => m.name ?? '(unnamed)',
		ids: (m) => ({ campaignId: m.campaignId ?? null, adGroupId: m.id ?? null, keywordId: null }),
	},
	keyword: {
		path: REPORTS.keyword, scoped: true, label: (m) => `${m.text ?? '(unnamed)'}${m.matchType ? ` ${m.matchType}` : ''}`,
		ids: (m) => ({ campaignId: m.campaignId ?? null, adGroupId: m.adGroupId ?? null, keywordId: m.id ?? null }),
	},
	'search-term': {
		path: REPORTS['search-term'], scoped: true, label: (m) => m.searchTermText ?? '(unnamed)',
		ids: (m) => ({ campaignId: m.campaignId ?? null, adGroupId: m.adGroupId ?? null, keywordId: asRow(m.keyword).id ?? null }),
	},
};

/**
 * Flatten one v1 report row — `{metadata, totalMetrics}` — into the
 * {@link MetricRow} every view consumes. Installs are `totalInstalls`, tap and
 * view-through together, which is what v5's `totalInstalls` counted too.
 * @param {Row} r
 * @param {string} level
 * @returns {MetricRow}
 */
function metricRow(r, level) {
	const meta = asRow(r.metadata);
	/** @type {Record<string, any>} */
	const t = asRow(r.totalMetrics);
	const spend = metric(t.localSpend ?? null), impressions = num(t.impressions), taps = num(t.taps);
	const installs = num(t.totalInstalls ?? t.tapInstalls);
	return {
		level, name: LEVELS[level].label(meta), ...LEVELS[level].ids(meta),
		status: meta.status ?? '',
		impressions, taps, installs, spend,
		currency: asRow(t.localSpend).currency ?? 'USD',
		cpi: installs ? round2(spend / installs) : null,
		cpt: taps ? round2(spend / taps) : null,
		ttr: impressions ? taps / impressions : 0,
		conversionRate: taps ? installs / taps : 0,
	};
}

/**
 * The campaigns a scoped report has to be asked about one by one: every level
 * below `campaign` refuses a request without a `campaignId` filter.
 * @param {string} org
 * @param {Json|null|undefined} campaign
 * @param {string} what
 * @returns {Promise<string[]>}
 */
async function campaignIds(org, campaign, what) {
	const ids = campaign ? [String(campaign)] : (await listCampaigns(org)).map((r) => String(r.id)).filter((id) => id && id !== 'undefined');
	if (!ids.length) throw new ShipError(`org ${org} has no campaigns to ${what}`, { hint: 'run `ship ads plan`, then `ship ads sync`' });
	return ids;
}

/**
 * Raw rows of one report level, across every campaign when the level is scoped.
 * @param {string} org
 * @param {string} level
 * @param {{from?: string, to?: string, campaign?: Json|null, adGroup?: Json|null}} window
 * @returns {Promise<Row[]>}
 */
export async function reportRows(org, level, { from, to, campaign, adGroup }) {
	const spec = LEVELS[level];
	const narrow = adGroup ? [filter('adGroupId', String(adGroup))] : [];
	if (!spec.scoped) {
		const filters = campaign ? [filter('campaignId', String(campaign))] : [];
		return v1Report(spec.path, ctxOf(org), { from, to, filters });
	}
	const out = [];
	for (const id of await campaignIds(org, campaign, level === 'search-term' ? 'mine' : 'report on'))
		out.push(...(await v1Report(spec.path, ctxOf(org), { from, to, filters: [filter('campaignId', id), ...narrow] })));
	return out;
}

/**
 * Pull one report level and flatten each row into a {@link MetricRow}.
 * @param {string} org
 * @param {string} level
 * @param {{from?: string, to?: string, campaign?: Json|null, adGroup?: Json|null}} window
 * @returns {Promise<MetricRow[]>}
 */
export async function pullReport(org, level, window) {
	return (await reportRows(org, level, window)).map((r) => metricRow(r, level));
}

/**
 * Campaign totals over the last `days` days, today included — what `ship
 * status` and `ship portfolio` put beside revenue.
 * @param {string} org
 * @param {number} days
 * @param {number} [now]
 * @returns {Promise<MetricRow[]>}
 */
export const recentCampaigns = (org, days, now = Date.now()) =>
	pullReport(org, 'campaign', { from: isoDay(now - (days - 1) * DAY_MS), to: isoDay(now) });

/**
 * The single object a write answered with. Null under `--dry-run`.
 * @param {Json|null} payload
 * @returns {Row|null}
 */
const one = (payload) => (payload === null ? null : asRow(rowsOfV1(payload)[0]));

/**
 * @param {Row[]} list
 * @param {Json} name
 * @returns {Row|null}
 */
const byName = (list, name) => list.find((r) => r.name === name) ?? null;

/** @param {string} org @returns {Promise<Row[]>} */
export const listCampaigns = async (org) => (await v1Query(PATHS.campaigns, ctxOf(org))).map(campaignRowV1);
/** @param {string} org @param {string} campaignId @returns {Promise<Row[]>} */
export const listAdGroups = async (org, campaignId) =>
	(await v1Query(PATHS.adGroups, ctxOf(org), { filters: [filter('campaignId', Number(campaignId))] })).map(adGroupRowV1);
/** @param {string} org @param {string} _campaignId @param {string} adGroupId @returns {Promise<Row[]>} */
export const listKeywords = async (org, _campaignId, adGroupId) =>
	(await v1Query(PATHS.keywords, ctxOf(org), { filters: [filter('adGroupId', Number(adGroupId))] })).map(keywordRowV1);
/**
 * Campaign-level negatives only: `adGroupId IS_NULL` beside the campaign. The
 * endpoint refuses a query with no `adGroupId` clause at all.
 * @param {string} org @param {string} campaignId @returns {Promise<Row[]>}
 */
const listNegatives = async (org, campaignId) =>
	(await v1Query(PATHS.negativeKeywords, ctxOf(org), { filters: [filter('campaignId', Number(campaignId)), filter('adGroupId', null, 'IS_NULL')] })).map(keywordRowV1);

/**
 * @param {string} org
 * @param {import('./ads-plan.mjs').PlannedCampaign} cp
 * @param {string|number} adamId
 * @param {string} currency
 * @returns {Promise<Row|null>}
 */
export const createCampaign = async (org, cp, adamId, currency) =>
	one(await v1Write(WRITES.campaigns, { ...ctxOf(org), body: campaignBodyV1(cp, adamId, currency) }));
/**
 * @param {string} org
 * @param {Json} id
 * @param {import('./ads-plan.mjs').PlannedCampaign} cp
 * @param {string|number} adamId
 * @param {string} currency
 * @returns {Promise<Json|null>}
 */
export const updateCampaign = (org, id, cp, adamId, currency) =>
	v1Write(`${WRITES.campaigns}/${String(id)}`, { ...ctxOf(org), method: 'PUT', body: campaignUpdateV1(cp, adamId, currency) });

/**
 * Create an ad group, and — unless the plan binds a Custom Product Page to it —
 * the default-product-page ad it needs to serve. v5 served the default page
 * implicitly; v1 serves nothing from an ad group without an ad.
 * @param {string} org
 * @param {string} campaignId
 * @param {import('./ads-plan.mjs').AdGroupSpec & {productPage?: Json}} spec
 * @param {string} currency
 * @returns {Promise<Row|null>}
 */
export async function createAdGroup(org, campaignId, spec, currency) {
	const created = one(await v1Write(WRITES.adGroups, { ...ctxOf(org), body: adGroupBodyV1(spec, currency, campaignId) }));
	if (created?.id && !spec.productPage) await ensureDefaultAd(org, campaignId, String(created.id), spec.name);
	return created;
}
/**
 * @param {string} org
 * @param {string} _campaignId
 * @param {Json} id
 * @param {import('./ads-plan.mjs').AdGroupSpec} spec
 * @param {string} currency
 * @returns {Promise<Json|null>}
 */
export const updateAdGroup = (org, _campaignId, id, spec, currency) =>
	v1Write(`${WRITES.adGroups}/${String(id)}`, { ...ctxOf(org), method: 'PUT', body: adGroupUpdateV1(spec, currency) });
/**
 * @param {string} org
 * @param {string} _campaignId
 * @param {Json} id
 * @returns {Promise<Json|null>}
 */
export const pauseAdGroup = (org, _campaignId, id) =>
	v1Write(`${WRITES.adGroups}/${String(id)}`, { ...ctxOf(org), method: 'PUT', body: { status: 'PAUSED' } });

/**
 * @param {string} org
 * @param {string} _campaignId
 * @param {string} adGroupId
 * @param {KeywordInput[]} list
 * @param {string} currency
 * @returns {Promise<Row[]>}
 */
export const createKeywords = async (org, _campaignId, adGroupId, list, currency) =>
	(await v1Bulk(WRITES.keywordsCreate, list.map((k) => keywordBodyV1({ text: k.text, matchType: k.matchType, bid: k.bid ?? k.bidAmount ?? 0 }, Number(adGroupId), currency)), ctxOf(org))).map(keywordRowV1);
/**
 * @param {string} org
 * @param {string} _campaignId
 * @param {string} _adGroupId
 * @param {KeywordInput[]} list
 * @param {string} [currency]
 * @returns {Promise<Row[]>}
 */
export const updateKeywords = async (org, _campaignId, _adGroupId, list, currency = 'USD') =>
	v1Bulk(WRITES.keywordsUpdate, list.map((k) => keywordBodyV1({ id: k.id, bid: k.bid ?? k.bidAmount, status: k.status ?? 'ACTIVE' }, null, currency)), ctxOf(org));
/**
 * @param {string} org
 * @param {string} campaignId
 * @param {string} adGroupId
 * @param {Json[]} ids
 * @returns {Promise<Row[]>}
 */
export const pauseKeywords = (org, campaignId, adGroupId, ids) =>
	updateKeywords(org, campaignId, adGroupId, ids.map((id) => ({ id, status: 'PAUSED' })));

/**
 * Update an ad group in place or create it, and say which happened.
 * @param {string} org
 * @param {string} campaignId
 * @param {Row[]} groups
 * @param {import('./ads-plan.mjs').AdGroupSpec} spec
 * @param {string} currency
 * @returns {Promise<{group: Row|null|undefined, created: boolean}>}
 */
export async function ensureAdGroup(org, campaignId, groups, spec, currency) {
	const found = byName(groups, spec.name);
	if (found) {
		await updateAdGroup(org, campaignId, String(found.id), spec, currency);
		return { group: found, created: false };
	}
	return { group: await createAdGroup(org, campaignId, spec, currency), created: true };
}
/**
 * Create the keywords the plan wants that the ad group lacks, reprice the rest.
 * @param {string} org
 * @param {string} campaignId
 * @param {string} adGroupId
 * @param {KeywordInput[]} wanted
 * @param {string} currency
 * @returns {Promise<{created: number, updated: number}>}
 */
export async function ensureKeywords(org, campaignId, adGroupId, wanted, currency) {
	if (!wanted.length) return { created: 0, updated: 0 };
	const have = await listKeywords(org, campaignId, adGroupId);
	const missing = [], present = [];
	for (const k of wanted) {
		const hit = have.find((h) => h.text === k.text && h.matchType === k.matchType);
		if (hit) present.push({ id: hit.id, bid: k.bid });
		else missing.push(k);
	}
	if (missing.length) await createKeywords(org, campaignId, adGroupId, missing, currency);
	if (present.length) await updateKeywords(org, campaignId, adGroupId, present, currency);
	return { created: missing.length, updated: present.length };
}
/**
 * Negate every wanted keyword the campaign does not already have.
 * @param {string} org
 * @param {string} campaignId
 * @param {{text: Json, matchType: Json}[]} wanted
 * @returns {Promise<number>}
 */
export async function ensureNegatives(org, campaignId, wanted) {
	if (!wanted.length) return 0;
	const have = await listNegatives(org, campaignId);
	const missing = wanted.filter((k) => !have.some((h) => h.text === k.text && h.matchType === k.matchType));
	if (!missing.length) return 0;
	await v1Bulk(WRITES.negativesCreate, missing.map((k) => negativeBodyV1(k, campaignId)), ctxOf(org));
	return missing.length;
}

/** @param {Row} c @returns {Row} */
const destParams = (c) => asRow(asRow(c.destination).parameters);

/**
 * The creative a destination needs, reused when one exists — creatives are
 * account-wide, so one default-page creative serves every ad group.
 * @param {string} org
 * @param {string|number} adamId
 * @param {{name: Json, productPageId?: Json}} want
 * @param {{creatives?: Row[]}} cache
 * @returns {Promise<string|null>} null under `--dry-run`
 */
async function ensureCreative(org, adamId, { name, productPageId }, cache) {
	cache.creatives ??= (await v1Query(PATHS.creatives, ctxOf(org))).map(asRow);
	const type = productPageId ? 'CUSTOM_PRODUCT_PAGE' : 'DEFAULT_PRODUCT_PAGE';
	const hit = cache.creatives.find((c) => c.creativeType === type && c.deleted !== true && String(destParams(c).adamId ?? '') === String(adamId)
		&& String(destParams(c).productPageId ?? '') === String(productPageId ?? ''));
	if (hit?.id) return String(hit.id);
	const made = one(await v1Write(WRITES.creatives, { ...ctxOf(org), body: creativeBodyV1(name, adamId, productPageId) }));
	if (!made?.id) return null;
	cache.creatives.push(made);
	return String(made.id);
}

/**
 * Make `creativeId` the ad group's one enabled ad. Apple allows a single
 * enabled ad per ad group, so any other enabled ad is paused first; an ad's
 * creative is immutable, so a different page means a different ad.
 * @param {string} org
 * @param {string} adGroupId
 * @param {string} creativeId
 * @param {string} name
 * @returns {Promise<void>}
 */
async function ensureOnlyAd(org, adGroupId, creativeId, name) {
	const ads = (await v1Query(PATHS.ads, ctxOf(org), { filters: [filter('adGroupId', Number(adGroupId))] })).map(asRow);
	const mine = ads.find((a) => String(a.creativeId ?? '') === creativeId && a.deleted !== true) ?? null;
	for (const a of ads)
		if (a !== mine && a.status === 'ENABLED' && a.deleted !== true) {
			note(`pausing ad ${String(a.id)} "${String(a.name ?? '')}" — one enabled ad per ad group`);
			await v1Write(`${WRITES.ads}/${String(a.id)}`, { ...ctxOf(org), method: 'PUT', body: { status: 'PAUSED' } });
		}
	if (mine?.status === 'ENABLED') return;
	if (mine) await v1Write(`${WRITES.ads}/${String(mine.id)}`, { ...ctxOf(org), method: 'PUT', body: { status: 'ENABLED' } });
	else await v1Write(WRITES.ads, { ...ctxOf(org), body: { name, adGroupId: Number(adGroupId), creativeId: Number(creativeId), status: 'ENABLED' } });
}

/**
 * The default-product-page ad a fresh ad group needs. The app is read off the
 * campaign, whose `promotedObjectId` is the adamId and cannot change.
 * @param {string} org
 * @param {string} campaignId
 * @param {string} adGroupId
 * @param {Json} groupName
 * @returns {Promise<void>}
 */
async function ensureDefaultAd(org, campaignId, adGroupId, groupName) {
	const campaign = asRow(rowsOfV1(await v1Request(`${WRITES.campaigns}/${campaignId}`, ctxOf(org)))[0]);
	const adamId = campaign.promotedObjectId;
	if (!adamId) {
		warn(`campaign ${campaignId} names no app — ad group ${adGroupId} has no ad and will not serve until one is added`);
		return;
	}
	const creativeId = await ensureCreative(org, String(adamId), { name: `${String(adamId)} · default product page` }, {});
	if (creativeId) await ensureOnlyAd(org, adGroupId, creativeId, `${String(groupName)} · default`);
}

/**
 * Point an ad group's single enabled ad at the Custom Product Page `page` names.
 * @param {string} org
 * @param {string|number} adamId
 * @param {string} _campaignId
 * @param {string} adGroupId
 * @param {{name: Json, slug: string}} page
 * @param {{pages?: Row[], creatives?: Row[]}} cache
 * @returns {Promise<boolean>}
 */
export async function bindProductPage(org, adamId, _campaignId, adGroupId, page, cache) {
	cache.pages ??= (await v1Query(PATHS.productPages, ctxOf(org), { filters: [filter('adamId', Number(adamId))] })).map(asRow);
	const live = cache.pages.find((p) => p.name === page.name);
	if (!live?.id) {
		warn(`product page "${page.name}" is not in Apple Ads yet — \`ship meta cpp apply ${page.slug}\`, then re-run sync`);
		return false;
	}
	const name = `${page.name} · CPP`;
	const creativeId = await ensureCreative(org, adamId, { name, productPageId: live.id }, cache);
	if (creativeId) await ensureOnlyAd(org, adGroupId, creativeId, name);
	return true;
}

/**
 * @param {{id: string|null}} target
 * @param {Json} id
 */
const sameId = (target, id) => id !== null && id !== undefined && String(target.id) === String(id);

/**
 * Read the whole account: campaigns with their ad groups, keywords, negatives
 * and, when `performance`, the flattened metrics for each level, joined by id.
 * @param {string} org
 * @param {{performance?: boolean, from?: string, to?: string}} [opts]
 * @returns {Promise<{campaigns: SnapshotCampaign[]}>}
 */
export async function readAccount(org, { performance = true, from, to } = {}) {
	/** @type {SnapshotCampaign[]} */
	const campaigns = [];
	for (const raw of await listCampaigns(org)) {
		/** @type {SnapshotCampaign} */
		const cp = normaliseCampaign(raw);
		if (!cp.id) continue;
		cp.negativeKeywords = (await listNegatives(org, cp.id)).map(normaliseKeyword);
		for (const rawGroup of await listAdGroups(org, cp.id)) {
			/** @type {SnapshotAdGroup} */
			const g = normaliseAdGroup(rawGroup);
			if (!g.id) continue;
			g.keywords = (await listKeywords(org, cp.id, g.id)).map(normaliseKeyword);
			cp.adGroups.push(g);
		}
		campaigns.push(cp);
	}
	if (!performance || !campaigns.length) return { campaigns };
	/** @param {string} level @returns {Promise<MetricRow[]>} */
	const pull = (level) => pullReport(org, level, { from, to }).catch(() => []);
	const [cps, groups, kws] = [await pull('campaign'), await pull('ad-group'), await pull('keyword')];
	for (const cp of campaigns) {
		cp.performance = cps.find((r) => sameId(cp, r.campaignId)) ?? cp.performance;
		for (const g of cp.adGroups) {
			g.performance = groups.find((r) => sameId(g, r.adGroupId)) ?? g.performance;
			for (const k of g.keywords) k.performance = kws.find((r) => sameId(k, r.keywordId)) ?? k.performance;
		}
	}
	return { campaigns };
}
