// Apple Ads Platform API v1. The fixtures are real responses captured from a
// live ad account, not invented ones — the preview guide is wrong in four
// places and every test below that says "verified" is pinning an observed
// shape against it.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
	PATHS,
	REPORTS,
	V1_BASE,
	WRITES,
	adGroupBodyV1,
	adGroupRowV1,
	adGroupUpdateV1,
	bulkBody,
	bulkResults,
	campaignRowV1,
	amountV1,
	campaignBodyV1,
	campaignUpdateV1,
	creativeBodyV1,
	errorTextV1,
	filter,
	keywordBodyV1,
	keywordRowV1,
	moneyOfV1,
	negativeBodyV1,
	normaliseAdGroupV1,
	normaliseCampaignV1,
	normaliseKeywordV1,
	paginationOfV1,
	queryAll,
	queryBody,
	reportBodyV1,
	reportRowsV1,
	rowsOfV1,
	timeOutV1,
	v1Time,
} from '../src/lib/ads-v1.mjs';
import { forgetToken, tokenFrom, v1Account, v1Bulk, v1Error, v1Me, v1Query, v1Report, v1Request, v1Whoami, v1Write } from '../src/lib/ads-http.mjs';
import { setDryRun } from '../src/exec.mjs';
import { liveAdsV1 } from './fixtures/live.mjs';

/** A campaign exactly as `POST /v1/campaigns/query` returned it. */
const CAMPAIGN = {
	adAccountId: 23259140,
	bidStrategy: { bidStrategyGoal: 'TAP', bidStrategyType: 'MANUAL_CPT' },
	billingEvent: 'TAPS',
	creationTime: '2026-08-23T18:28:09.044',
	dailyBudget: { value: { amount: '1', currency: 'USD' } },
	deleted: false,
	displayStatus: 'RUNNING',
	id: 2144514548,
	modificationTime: '2026-08-26T22:10:05.085',
	name: 'Wrenchy · Brand · US',
	promotedObjectId: '6797103341',
	promotedObjectType: 'APPSTORE_APP',
	status: 'ENABLED',
	systemStatus: 'RUNNING',
	systemStatusLimitingReasons: [],
	targeting: { countryOrRegion: { include: ['US'] }, supplyPlacement: { include: ['APPSTORE_SEARCH_RESULTS'] } },
};

/** `GET /v1/me` with an invalid bearer token, captured live on 2026-09-05. */
const UNAUTHORIZED_401 = liveAdsV1('me-unauthorized-401');

/** An ad group and a keyword, likewise captured live. */
const AD_GROUP = {
	adAccountId: 23259140,
	automatedKeywordsOptIn: false,
	bidStrategy: { bid: { amount: '0.3', currency: 'USD' }, bidStrategyGoal: 'TAP', bidStrategyType: 'MANUAL_CPT' },
	campaignId: 2144514548,
	displayStatus: 'RUNNING',
	id: 2150517787,
	modificationTime: '2026-08-26T22:10:14.224',
	name: 'Brand · Exact',
	status: 'ENABLED',
};
const KEYWORD = {
	adGroupId: 2150517787,
	bid: { amount: '0.3', currency: 'USD' },
	campaignId: 2144514548,
	id: 2304141389,
	matchType: 'EXACT',
	modificationTime: '2026-08-26T22:10:14.224',
	status: 'ENABLED',
	text: 'wrenchy car service log',
};

// ── request grammar ─────────────────────────────────────────────────────────

test('a filter carries `value`, singular — `values` is what v1 rejects', () => {
	assert.deepEqual(filter('campaignId', 2144514548), { field: 'campaignId', operator: 'EQUALS', value: 2144514548 });
	assert.equal('values' in filter('campaignId', 1), false);
});

test('campaignId defaults to EQUALS, which is the only operator v1 accepts for it', () => {
	assert.equal(filter('campaignId', 1).operator, 'EQUALS');
	assert.equal(filter('text', ['a'], 'IN').operator, 'IN');
});

test('pagination is pageSize/offset — limit, size and maxResults are all refused', () => {
	assert.deepEqual(queryBody({ pageSize: 2, offset: 4 }).pagination, { pageSize: 2, offset: 4 });
	assert.equal('pagination' in queryBody(), false, 'an unpaged body carries no pagination block at all');
	assert.deepEqual(queryBody({ filters: [filter('campaignId', 7)] }), { filters: [{ field: 'campaignId', operator: 'EQUALS', value: 7 }] });
	assert.deepEqual(queryBody({ sorting: [{ field: 'name' }] }).sorting, [{ field: 'name', order: 'ASC' }], 'v1 sorts by `order`; v5 said `sortOrder`');
});

test('paging walks by offset and stops on a short page', async () => {
	const pages = [];
	const rows = await queryAll(async (body) => {
		pages.push(body.pagination);
		const offset = body.pagination.offset;
		return { rows: offset === 0 ? [1, 2] : [3], pageSize: 2 };
	}, { pageSize: 2 });
	assert.deepEqual(rows, [1, 2, 3]);
	assert.deepEqual(pages, [{ pageSize: 2, offset: 0 }, { pageSize: 2, offset: 2 }]);
});

test('paging stops at max rather than following a server that never shortens', async () => {
	const rows = await queryAll(async () => ({ rows: [1, 2], pageSize: 2 }), { pageSize: 2, max: 4 });
	assert.equal(rows.length, 4);
});

// ── response envelope ───────────────────────────────────────────────────────

test('result is a bare array on every query endpoint, not a rows wrapper', () => {
	assert.deepEqual(rowsOfV1({ result: [CAMPAIGN] }), [CAMPAIGN]);
	assert.deepEqual(rowsOfV1({ result: { orgId: 1 } }), [{ orgId: 1 }], 'a single object still reads as one row');
	assert.deepEqual(rowsOfV1({ result: null }), []);
	assert.deepEqual(rowsOfV1(undefined), []);
	assert.deepEqual(paginationOfV1({ pagination: { pageSize: 4, offset: 0 } }), { pageSize: 4, offset: 0 });
});

test('both error envelopes surface their message, because v1 answers in both', () => {
	const v1 = { error: { code: 'VALIDATION_ERROR', details: [{ code: 'REQUEST_UNRECOGNIZED_PROPERTY', message: 'Unrecognized field [limit].', info: { field: 'limit' } }] } };
	assert.match(errorTextV1(v1), /VALIDATION_ERROR.*Unrecognized field \[limit\]\.\s*\[limit\]/);

	// The `errors` nesting used to be read as the legacy v5 service answering.
	// It is what v1 itself returns for auth failures — see UNAUTHORIZED_401.
	assert.match(errorTextV1(UNAUTHORIZED_401), /UNAUTHORIZED.*Invalid token/);
	assert.equal(errorTextV1(null, 500), 'HTTP 500');
});

test('money is read from either nesting, because campaigns and keywords disagree', () => {
	assert.deepEqual(moneyOfV1(CAMPAIGN.dailyBudget), { amount: 1, currency: 'USD' }, 'campaign budgets nest under value');
	assert.deepEqual(moneyOfV1(KEYWORD.bid), { amount: 0.3, currency: 'USD' }, 'a keyword bid does not');
	assert.deepEqual(moneyOfV1(undefined), { amount: 0, currency: 'USD' });
	assert.deepEqual(amountV1(1.5), { amount: '1.50', currency: 'USD' });
});

test('a v1 timestamp has no zone, so one is added rather than assumed local', () => {
	assert.equal(v1Time('2026-08-23T18:28:09.044'), '2026-08-23T18:28:09.044Z');
	assert.equal(v1Time('2026-08-23T18:28:09.044Z'), '2026-08-23T18:28:09.044Z', 'an existing zone is left alone');
	assert.equal(v1Time('2026-08-23T18:28:09+02:00'), '2026-08-23T18:28:09+02:00');
	assert.equal(v1Time(null), null);
});

// ── request bodies ──────────────────────────────────────────────────────────

test('a campaign body puts geo and placement inside targeting', () => {
	const body = campaignBodyV1({ name: 'X', dailyBudget: 3, countriesOrRegions: ['US', 'CA'], supplySources: ['APPSTORE_SEARCH_RESULTS'] }, 6797103341, 'USD');
	assert.deepEqual(body.targeting, { countryOrRegion: { include: ['US', 'CA'] }, supplyPlacement: { include: ['APPSTORE_SEARCH_RESULTS'] } });
	assert.equal('countriesOrRegions' in body, false, 'the v5 spelling is gone, not merely renamed');
	assert.equal('supplySources' in body, false);
});

test('a campaign body carries the extra dailyBudget.value level the guide omits', () => {
	const body = campaignBodyV1({ name: 'X', dailyBudget: 3, countriesOrRegions: ['US'] }, 1, 'USD');
	assert.deepEqual(body.dailyBudget, { value: { amount: '3.00', currency: 'USD' } });
	assert.equal('dailyBudgetAmount' in body, false);
});

test('a campaign promotes an object by id and type, and neither may be updated', () => {
	const cp = { name: 'X', dailyBudget: 3, countriesOrRegions: ['US'], startTime: '2026-09-01' };
	const body = campaignBodyV1(cp, 6797103341, 'USD');
	assert.equal(body.promotedObjectId, '6797103341');
	assert.equal(body.promotedObjectType, 'APPSTORE_APP');
	assert.equal('adamId' in body, false);
	const update = campaignUpdateV1(cp, 6797103341, 'USD');
	for (const immutable of ['promotedObjectId', 'promotedObjectType', 'billingEvent', 'startTime'])
		assert.equal(immutable in update, false, `${immutable} is immutable after create`);
	assert.deepEqual(update.dailyBudget, body.dailyBudget, 'what can change, still does');
});

test('an ad group bid moves into bidStrategy, and pricingModel is CPT and required', () => {
	const body = adGroupBodyV1({ name: 'G', defaultBidAmount: 0.6 }, 'USD', '2144514548');
	assert.deepEqual(body.bidStrategy, { bid: { amount: '0.60', currency: 'USD' }, bidStrategyGoal: 'TAP', bidStrategyType: 'MANUAL_CPT' });
	assert.equal(body.pricingModel, 'CPT', 'Apple\'s create reference: "The `pricingModel` field is also required"');
	assert.equal(body.campaignId, 2144514548, 'the parent is a body field now, not a path segment');
	assert.equal('defaultBidAmount' in body, false);
	assert.match(String(body.startTime), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}$/, 'an ad group starts now, written the way v1 reads times back');
	assert.equal('campaignId' in adGroupBodyV1({ name: 'G', defaultBidAmount: 0.6 }, 'USD'), false);
});

test('a keyword bid is plain `bid`, and ACTIVE became ENABLED', () => {
	const create = keywordBodyV1({ text: 'car log', matchType: 'EXACT', bid: 0.3 }, 2150517787, 'USD');
	assert.deepEqual(create, { adGroupId: 2150517787, text: 'car log', matchType: 'EXACT', bid: { amount: '0.30', currency: 'USD' }, status: 'ENABLED' });
	assert.equal('bidStrategy' in create, false, 'bidStrategy.bid is the ad-group spelling and is rejected here');

	const update = keywordBodyV1({ id: 7, status: 'ACTIVE' }, 1, 'USD');
	assert.deepEqual(update, { id: 7, status: 'ENABLED' }, 'an update addresses by id and carries no bid it was not given');
	assert.equal(keywordBodyV1({ id: 7, status: 'PAUSED' }, 1, 'USD').status, 'PAUSED');
});

test('a creative is its own entity, and a CPP one names the product page', () => {
	const dpp = creativeBodyV1('Glovebox DPP', 6797103341);
	assert.equal(dpp.creativeType, 'DEFAULT_PRODUCT_PAGE');
	assert.deepEqual(dpp.destination.parameters, { adamId: '6797103341' });
	const cpp = creativeBodyV1('Runners · CPP', 6797103341, 998877);
	assert.equal(cpp.creativeType, 'CUSTOM_PRODUCT_PAGE');
	assert.equal(cpp.destination.parameters.productPageId, '998877');
});

// ── normalisation ───────────────────────────────────────────────────────────

test('a live campaign normalises to the shape the reconciler already speaks', () => {
	const cp = normaliseCampaignV1(CAMPAIGN);
	assert.equal(cp.id, '2144514548');
	assert.equal(cp.dailyBudget, 1);
	assert.deepEqual(cp.countriesOrRegions, ['US']);
	assert.deepEqual(cp.supplyPlacement, ['APPSTORE_SEARCH_RESULTS']);
	assert.equal(cp.modificationTime, '2026-08-26T22:10:05.085Z');
	assert.deepEqual(cp.limitingReasons, []);
});

test('a live ad group and keyword normalise off their own bid spellings', () => {
	assert.equal(normaliseAdGroupV1(AD_GROUP).defaultBidAmount, 0.3);
	assert.equal(normaliseAdGroupV1(AD_GROUP).campaignId, '2144514548');
	assert.equal(normaliseKeywordV1(KEYWORD).bidAmount, 0.3);
	assert.equal(normaliseKeywordV1(KEYWORD).text, 'wrenchy car service log');
	assert.equal(normaliseKeywordV1({}).id, null, 'a row with nothing in it normalises rather than throwing');
	assert.equal(normaliseCampaignV1(undefined).id, null);
});

// ── http ────────────────────────────────────────────────────────────────────

const okFetch = (payload, status = 200) => async () => ({ ok: status < 400, status, text: async () => JSON.stringify(payload) });
const ctx = { adAccountId: 23259140, token: async () => 'tok' };

test('a request signs with the borrowed token and the ad account context', async () => {
	let seen = null;
	await v1Request(PATHS.me, {
		...ctx,
		fetch: async (url, init) => {
			seen = { url, init };
			return { ok: true, status: 200, text: async () => JSON.stringify({ result: { orgId: 1 } }) };
		},
	});
	assert.equal(seen.url, `${V1_BASE}me`);
	assert.equal(seen.init.headers.Authorization, 'Bearer tok');
	assert.equal(seen.init.headers['X-AP-Context'], 'adAccountId=23259140');
	assert.equal(seen.init.body, undefined, 'a GET carries no body and no content-type');
});

test('a query POSTs the body and pages until the rows run out', async () => {
	const bodies = [];
	const rows = await v1Query(PATHS.campaigns, {
		...ctx,
		fetch: async (_url, init) => {
			const body = JSON.parse(init.body);
			bodies.push(body);
			const first = body.pagination.offset === 0;
			return { ok: true, status: 200, text: async () => JSON.stringify({ result: first ? [CAMPAIGN, CAMPAIGN] : [CAMPAIGN], pagination: { pageSize: 2, offset: body.pagination.offset } }) };
		},
	}, { filters: [filter('campaignId', 7)], pageSize: 2 });
	assert.equal(rows.length, 3);
	assert.deepEqual(bodies[0].filters, [{ field: 'campaignId', operator: 'EQUALS', value: 7 }]);
});

test('an ad account id is required before anything is sent', async () => {
	await assert.rejects(() => v1Request(PATHS.me, { adAccountId: '', token: async () => 't', fetch: okFetch({}) }), /no Apple Ads ad account id/);
});

test('503 reads as an unrouted path, because on this host that is what it means', () => {
	const err = v1Error('ad-groups/query', 503, null, '<html>503</html>');
	assert.match(err.message, /not a routed path/);
	assert.match(err.hint, /adgroups.*not.*ad-groups/);
});

// The whole reason this file has a captured 401 in it: shipkit used to read
// that envelope as "the legacy v5 service answered", so a revoked token told
// the operator to check the spelling of a path that was already correct.
test('a 401 reads as a credential failure, not as a misspelled path', () => {
	const err = v1Error('me', 401, UNAUTHORIZED_401, JSON.stringify(UNAUTHORIZED_401));
	assert.match(err.message, /refused the credentials \(401\)/);
	assert.doesNotMatch(err.message, /not a v1 path/);
	assert.match(err.hint, /UNAUTHORIZED.*Invalid token/, "Apple's own words come first");
	assert.match(err.hint, /ship ads login/, 'and the operator is told what to do about it');
});

test('a 403 is a credential failure too, because org access is refused the same way', () => {
	const err = v1Error('campaigns/query', 403, UNAUTHORIZED_401, '');
	assert.match(err.message, /refused the credentials \(403\)/);
});

test('any other failure carries Apple\u2019s complaint rather than a guess about the path', () => {
	const err = v1Error('campaigns/query', 404, { data: null, error: { errors: [{ messageCode: 'RESOURCE_NOT_FOUND', message: 'Resource not found', field: '' }] } }, '');
	assert.match(err.message, /failed/);
	assert.match(err.hint, /RESOURCE_NOT_FOUND/);
	assert.doesNotMatch(err.hint, /legacy/);
});

test('a body that is not JSON falls back to the status and the raw text', () => {
	const err = v1Error('campaigns/query', 500, null, 'upstream exploded');
	assert.match(err.hint, /HTTP 500 upstream exploded/);
});

test('v1Me reports a refused token as refused credentials rather than as ok', async () => {
	const me = await v1Me({ ...ctx, fetch: okFetch(UNAUTHORIZED_401, 401) });
	assert.equal(me.ok, false);
	assert.match(me.detail, /refused the credentials \(401\)/);
	assert.match(me.detail, /Invalid token/);
});

test("a rejected body surfaces Apple's own field-level complaint", async () => {
	const payload = { error: { code: 'VALIDATION_ERROR', details: [{ code: 'REQUEST_UNRECOGNIZED_PROPERTY', message: 'Unrecognized field [limit]', info: { field: 'limit' } }] } };
	await assert.rejects(() => v1Request(PATHS.campaigns, { ...ctx, method: 'POST', body: {}, fetch: okFetch(payload, 400) }), (err) => {
		assert.match(err.hint, /Unrecognized field \[limit\]/);
		return true;
	});
});

test('a body that is not JSON at all still fails with the status', async () => {
	await assert.rejects(
		() => v1Request(PATHS.me, { ...ctx, fetch: async () => ({ ok: false, status: 502, text: async () => 'bad gateway' }) }),
		/failed/,
	);
});

test('v1Me answers rather than throws, so a probe can report why it failed', async () => {
	assert.deepEqual(await v1Me({ ...ctx, fetch: okFetch({ result: { orgId: 23259140, userId: 107265077 } }) }), {
		ok: true, orgId: 23259140, userId: 107265077, detail: '',
	});
	const bad = await v1Me({ ...ctx, fetch: okFetch(null, 503) });
	assert.equal(bad.ok, false);
	assert.match(bad.detail, /not a routed path/);
});

test('the token is read from whichever key asc used', () => {
	assert.equal(tokenFrom('{"access_token":"a"}'), 'a');
	assert.equal(tokenFrom('{"accessToken":"b"}'), 'b');
	assert.equal(tokenFrom('some banner\n{"token":"c"}'), 'c', 'asc occasionally prefixes a banner');
	assert.throws(() => tokenFrom('not json'), /no JSON/);
	assert.throws(() => tokenFrom('{"expires_in":3600}'), /carried no token/);
});

test('reading the account filters ad groups and keywords by campaign, not by path', async () => {
	const asked = [];
	const { campaigns, adGroups, keywords } = await v1Account({
		...ctx,
		fetch: async (url, init) => {
			const body = JSON.parse(init.body);
			asked.push({ url: String(url).replace(V1_BASE, ''), filters: body.filters });
			const rows = url.endsWith(PATHS.campaigns) ? [CAMPAIGN] : url.endsWith(PATHS.adGroups) ? [AD_GROUP] : [KEYWORD];
			return { ok: true, status: 200, text: async () => JSON.stringify({ result: rows, pagination: { pageSize: 100, offset: 0 } }) };
		},
	});
	assert.deepEqual(campaigns.map((c) => c.id), ['2144514548']);
	assert.deepEqual(adGroups.map((g) => g.id), ['2150517787']);
	assert.deepEqual(keywords.map((k) => k.text), ['wrenchy car service log']);
	assert.deepEqual(asked.map((a) => a.url), [PATHS.campaigns, PATHS.adGroups, PATHS.keywords]);
	// The v5 route carried the parent in the path; v1 carries it in the body.
	assert.deepEqual(asked[1].filters, [{ field: 'campaignId', operator: 'EQUALS', value: 2144514548 }]);
	assert.deepEqual(asked[2].filters, asked[1].filters);
});

test('a campaign with no id is skipped rather than queried with a null parent', async () => {
	const { adGroups } = await v1Account({
		...ctx,
		fetch: okFetch({ result: [{ name: 'no id here' }], pagination: { pageSize: 100, offset: 0 } }),
	});
	assert.deepEqual(adGroups, []);
});

// ── the cutover: writes, bulk, reports ──────────────────────────────────────

test('paths are spelled the way the live host routes them', () => {
	assert.equal(PATHS.negativeKeywords, 'negative-keywords/query', '`negativekeywords/query` 503s — verified 2026-12-08');
	assert.equal(WRITES.keywordsCreate, 'keywords/bulk-create');
	assert.equal(WRITES.negativesCreate, 'negative-keywords/bulk-create');
	assert.deepEqual(Object.keys(REPORTS), ['campaign', 'ad-group', 'keyword', 'search-term'], 'the levels `ship ads report --level` takes');
	assert.equal(REPORTS['search-term'], 'reports/apps/searchterms/query');
});

test('a write time is UTC with milliseconds and no zone, as v1 reads them back', () => {
	assert.equal(timeOutV1('2026-09-01T07:00:00Z'), '2026-09-01T07:00:00.000');
	assert.equal(timeOutV1('2026-09-01'), '2026-09-01T00:00:00.000');
	assert.equal(timeOutV1('not a date'), 'not a date', 'Apple, not this, names what is wrong with it');
	assert.equal(timeOutV1(''), undefined);
	assert.equal(timeOutV1(null), undefined);
});

test('a campaign create carries the manual-CPT bid strategy Apple requires', () => {
	const body = campaignBodyV1({ name: 'X', dailyBudget: 3, countriesOrRegions: ['US'], startTime: '2026-09-01T00:00:00Z', endTime: '2026-10-01T00:00:00Z' }, 1, 'USD');
	assert.deepEqual(body.bidStrategy, { bidStrategyType: 'MANUAL_CPT', bidStrategyGoal: 'TAP' });
	assert.equal(body.startTime, '2026-09-01T00:00:00.000');
	assert.equal(body.endTime, '2026-10-01T00:00:00.000');
});

test('a campaign update leaves placement and bid strategy alone, and changes geo', () => {
	const update = campaignUpdateV1({ name: 'X', dailyBudget: 3, countriesOrRegions: ['US', 'GB'], supplySources: ['APPSTORE_TODAY_TAB'] }, 1, 'USD');
	assert.deepEqual(update.targeting, { countryOrRegion: { include: ['US', 'GB'] } }, 'a narrowed placement cannot be widened again, so it is never sent');
	assert.equal('bidStrategy' in update, false);
	assert.deepEqual(campaignUpdateV1({ name: 'X', dailyBudget: 3 }, 1, 'USD').targeting, { countryOrRegion: { include: [] } });
});

test('an ad group update drops what is fixed at create', () => {
	const update = adGroupUpdateV1({ name: 'G', defaultBidAmount: 0.6, endTime: '2026-10-01T00:00:00Z', status: 'PAUSED' }, 'USD');
	for (const fixed of ['pricingModel', 'startTime', 'campaignId']) assert.equal(fixed in update, false, `${fixed} is set once`);
	assert.equal(update.endTime, '2026-10-01T00:00:00.000');
	assert.equal(update.status, 'PAUSED');
});

test('a negative is campaign-level: campaignId set, adGroupId omitted', () => {
	assert.deepEqual(negativeBodyV1({ text: 'free', matchType: 'EXACT' }, '7'), { campaignId: 7, text: 'free', matchType: 'EXACT', status: 'ENABLED' });
});

test('a bulk body wraps each object with the correlation id its result echoes', () => {
	assert.deepEqual(bulkBody([{ id: 1 }, { id: 2 }]), { items: [{ correlationId: 0, data: { id: 1 } }, { correlationId: 1, data: { id: 2 } }] });
	assert.equal('allowPartialSuccess' in bulkBody([]), false, 'all-or-nothing: a half-applied plan is never reasoned about');
});

test('bulk results split what Apple made from what it refused, by correlation id', () => {
	const { ok, failed } = bulkResults({ result: [
		{ correlationId: 0, success: true, result: { id: 9, text: 'a' } },
		{ correlationId: 1, success: false, errors: [{ messageCode: 'DUPLICATE', message: 'already there', field: 'text' }] },
		{ correlationId: 2, success: false, error: { code: 'INVALID', details: [{ code: 'BAD', message: 'no', info: { field: 'bid' } }] } },
		{ success: false },
		{ id: 3 },
	] });
	assert.deepEqual(ok, [{ id: 9, text: 'a' }, { id: 3 }], 'an item with no wrapper is read as the object itself');
	assert.deepEqual(failed, ['#1 request failed: DUPLICATE already there [text]', '#2 INVALID: BAD no [bid]', '#? request failed']);
	assert.deepEqual(bulkResults(null), { ok: [], failed: [] });
});

test('a report body asks for totals over a window, newest spend first', () => {
	const body = reportBodyV1({ from: '2026-01-01', to: '2026-01-31', filters: [filter('campaignId', '1')], offset: 1000, pageSize: 1000 });
	assert.deepEqual(body, {
		timeRange: { start: '2026-01-01', end: '2026-01-31', timeZone: 'ORTZ' },
		filters: [{ field: 'campaignId', operator: 'EQUALS', value: '1' }],
		sorting: [{ field: 'localSpend', order: 'DESC' }],
		pagination: { offset: 1000, pageSize: 1000 },
	});
	assert.equal('granularity' in body.timeRange, false, 'no buckets: every row answers with totalMetrics');
	const open = reportBodyV1({ now: new Date('2026-12-08T12:00:00Z') });
	assert.deepEqual(open.timeRange, { start: '2026-11-09', end: '2026-12-08', timeZone: 'ORTZ' }, 'a missing window is the last 30 days');
	assert.equal('filters' in open, false);
	assert.equal(reportBodyV1({ to: '2026-03-30' }).timeRange.start, '2026-03-01');
});

test('report rows live under result.rows, not a bare result array', () => {
	assert.deepEqual(reportRowsV1({ result: { rows: [{ metadata: {} }, 3] } }), [{ metadata: {} }, {}]);
	assert.deepEqual(reportRowsV1({ result: {} }), [], 'an account with no spend answers an empty object');
	assert.deepEqual(reportRowsV1(null), []);
});

test('v1 rows read through the field names the rest of shipkit already uses', () => {
	const cp = campaignRowV1(CAMPAIGN);
	assert.deepEqual(cp.dailyBudgetAmount, { amount: '1', currency: 'USD' }, 'Apple\'s amount string, untouched');
	assert.deepEqual(cp.countriesOrRegions, ['US']);
	assert.deepEqual(cp.supplySources, ['APPSTORE_SEARCH_RESULTS']);
	assert.equal(cp.adamId, '6797103341');
	assert.equal(cp.modificationTime, `${CAMPAIGN.modificationTime}Z`, 'the zone v1 leaves off is added');
	assert.deepEqual(campaignRowV1({ dailyBudget: { amount: '2' } }).dailyBudgetAmount, { amount: '2' });
	const bare = campaignRowV1(null);
	assert.equal('dailyBudgetAmount' in bare, false);
	assert.deepEqual([bare.countriesOrRegions, bare.supplySources, bare.adamId, bare.modificationTime], [[], [], null, null]);

	assert.deepEqual(adGroupRowV1({ bidStrategy: { bid: { amount: '0.3', currency: 'USD' } } }).defaultBidAmount, { amount: '0.3', currency: 'USD' });
	assert.equal(adGroupRowV1(undefined).defaultBidAmount, null);

	const kw = keywordRowV1({ id: 1, status: 'ENABLED', bid: { amount: '0.3' } });
	assert.equal(kw.status, 'ACTIVE', 'the status every synced plan already stamped, so a cutover is not a diff');
	assert.deepEqual(kw.bidAmount, { amount: '0.3' });
	assert.equal(keywordRowV1({ status: 'PAUSED' }).status, 'PAUSED');
	assert.deepEqual([keywordRowV1({}).status, keywordRowV1({}).bidAmount], [null, null]);
});

/** A fetch that answers each request from `routes`, keyed `METHOD path`, and records it. */
function router(routes) {
	const seen = [];
	const fetch = async (url, init = {}) => {
		const key = `${init.method ?? 'GET'} ${String(url).slice(V1_BASE.length)}`;
		seen.push({ key, body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
		const answer = typeof routes[key] === 'function' ? routes[key](seen.at(-1).body) : routes[key];
		return new Response(JSON.stringify(answer ?? {}), { status: answer === undefined ? 404 : 200 });
	};
	return { fetch, seen, token: async () => 'tok' };
}

test('a write under --dry-run sends nothing and answers null', async () => {
	const r = router({ 'POST campaigns': { result: { id: 1 } } });
	setDryRun(true);
	try {
		assert.equal(await v1Write('campaigns', { ...r, adAccountId: 5, body: { name: 'x' } }), null);
		assert.deepEqual(await v1Bulk('keywords/bulk-create', [{ text: 'a' }], { ...r, adAccountId: 5 }), []);
	} finally {
		setDryRun(false);
	}
	assert.equal(r.seen.length, 0);
	assert.deepEqual(await v1Write('campaigns', { ...r, adAccountId: 5, body: { name: 'x' } }), { result: { id: 1 } });
	assert.equal(r.seen[0].key, 'POST campaigns', 'a write is a POST unless it says otherwise');
});

test('a bulk write returns what Apple made, and throws naming every refusal', async () => {
	const r = router({
		'POST keywords/bulk-create': (body) => ({ result: body.items.map((i) => ({ correlationId: i.correlationId, success: true, result: { id: 10 + i.correlationId, ...i.data } })) }),
		'POST keywords/bulk-update': { result: [{ correlationId: 0, success: false, errors: [{ messageCode: 'NOT_FOUND', message: 'gone' }] }] },
	});
	const made = await v1Bulk('keywords/bulk-create', [{ text: 'a' }, { text: 'b' }], { ...r, adAccountId: 5 });
	assert.deepEqual(made.map((k) => k.id), [10, 11]);
	await assert.rejects(() => v1Bulk('keywords/bulk-update', [{ id: 1 }], { ...r, adAccountId: 5 }), (err) => {
		assert.match(err.message, /refused 1 of 1/);
		assert.match(err.hint, /#0 request failed: NOT_FOUND gone/);
		return true;
	});
	assert.deepEqual(await v1Bulk('keywords/bulk-create', [], { ...r, adAccountId: 5 }), [], 'nothing to send is no call');
	assert.equal(r.seen.length, 2);
});

test('a report is paged by offset until a short page', async () => {
	let served = 0;
	const r = router({ 'POST reports/apps/campaigns/query': (body) => {
		served++;
		const n = body.pagination.offset === 0 ? 2 : 1;
		return { result: { rows: Array.from({ length: n }, (_, i) => ({ metadata: { id: body.pagination.offset + i } })) } };
	} });
	const rows = await v1Report('reports/apps/campaigns/query', { ...r, adAccountId: 5 }, { from: '2026-01-01', to: '2026-01-02', pageSize: 2 });
	assert.deepEqual(rows.map((x) => x.metadata.id), [0, 1, 2]);
	assert.equal(served, 2);
	assert.deepEqual(r.seen[1].body.pagination, { offset: 2, pageSize: 2 });
	const capped = await v1Report('reports/apps/campaigns/query', { ...r, adAccountId: 5 }, { pageSize: 2, max: 2 });
	assert.equal(capped.length, 2, '`max` stops the paging');
});

test('whoami reads /me and /acls with no ad account, in v5 field names', async () => {
	const r = router({
		'GET me': { result: { userId: 7, orgId: 40669820 } },
		'GET acls': { result: { acls: [{ adAccount: { id: 123, name: 'AwayFinder', orgId: 40669820 }, roles: ['Admin'] }, {}] } },
	});
	const { me, orgs } = await v1Whoami(r);
	assert.deepEqual(me, { userId: 7, parentOrgId: 40669820 });
	assert.deepEqual(orgs, [
		{ orgId: 123, orgName: 'AwayFinder', parentOrgId: 40669820, roleNames: ['Admin'] },
		{ orgId: null, orgName: null, parentOrgId: null, roleNames: [] },
	]);
	assert.ok(r.seen.every((s) => !('X-AP-Context' in s.headers)), 'neither call sits under an ad account');

	const empty = await v1Whoami(router({ 'GET me': { result: {} } }));
	assert.deepEqual(empty, { me: { userId: null, parentOrgId: null }, orgs: [] }, 'a refused /acls is no accounts, not a crash');
	assert.deepEqual(await v1Whoami(router({})), { me: null, orgs: [] });
});

test('a scoped call still needs an ad account; an unscoped one does not', async () => {
	const r = router({ 'GET me': { result: {} } });
	await assert.rejects(() => v1Request('me', { ...r, adAccountId: null }), /no Apple Ads ad account id/);
	assert.ok(await v1Request('me', { ...r, adAccountId: null, unscoped: true }));
});

test('the default token is minted once and reused, and a 401 forgets it', async () => {
	const { fakeBins, setBin, calls, resetCalls } = await import('./fixtures/cmd.mjs');
	await fakeBins(['asc']);
	setBin('asc', [['ads auth token', { out: { access_token: 'minted' } }]]);
	forgetToken();
	await resetCalls();
	let status = 200;
	const fetch = async (_url, init) => {
		assert.equal(init.headers.Authorization, 'Bearer minted');
		return new Response(JSON.stringify({ result: {} }), { status });
	};
	await v1Request('me', { adAccountId: 5, fetch });
	await v1Request('me', { adAccountId: 5, fetch });
	assert.equal((await calls()).length, 1, 'one asc spawn for two calls');
	status = 401;
	await assert.rejects(() => v1Request('me', { adAccountId: 5, fetch }), /refused the credentials/);
	status = 200;
	await v1Request('me', { adAccountId: 5, fetch });
	assert.equal((await calls()).length, 2, 'a refused token is minted again');

	forgetToken();
	setBin('asc', [['ads auth token', { err: 'no profile\nrun asc ads auth login', code: 1 }]]);
	await assert.rejects(() => v1Request('me', { adAccountId: 5, fetch }), (err) => {
		assert.match(err.message, /could not get an Apple Ads access token/);
		assert.match(err.hint, /run asc ads auth login/);
		return true;
	});
	forgetToken();
});
