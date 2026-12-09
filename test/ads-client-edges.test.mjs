// The Apple Ads client's payload tolerance, and the mutations `sync` reaches
// only through a reconciliation — over the Platform API v1, against the
// in-memory account in fixtures/apple-ads.mjs. Report rows are
// `{metadata, totalMetrics}` and each level labels itself from a different
// metadata field, so every one of those is exercised here directly; so is
// every branch of the creative/ad dance v1 added to a product-page binding.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeBins, fakeHome, setBin, withFetch } from './fixtures/cmd.mjs';
import { fakeAds, v1AdGroup, v1Campaign, v1Keyword, v1ReportRow } from './fixtures/apple-ads.mjs';

await fakeHome();
await fakeBins(['asc']);
setBin('asc', [['ads auth token', { out: { access_token: 'tok' } }]]);

const client = await import('../src/lib/ads-client.mjs');
const { setDryRun } = await import('../src/exec.mjs');
const { capture } = await import('./fixtures/cmd.mjs');

const ORG = '555';

/**
 * Run `fn` against an account seeded with `seed`; hand back the account too.
 * @template T @param {object} seed @param {(apple: ReturnType<typeof fakeAds>) => Promise<T>} fn
 */
async function against(seed, fn) {
	const apple = fakeAds(seed);
	const result = await withFetch(apple.fetch, () => fn(apple));
	return { result, apple };
}
/** @param {object} seed @param {string} level @param {object} [window] */
const pull = async (seed, level, window = {}) => (await against(seed, () => client.pullReport(ORG, level, window))).result;

const wrote = (apple) => apple.writes().map((c) => `${c.method} ${c.path}`);

// ── reports ─────────────────────────────────────────────────────────────────

test('a report level labels itself from whichever field its metadata carries', async () => {
	const campaigns = [v1Campaign(1, 'C')];
	assert.equal((await pull({ reports: { campaign: [v1ReportRow({ id: 1, name: 'Exact' })] } }, 'campaign'))[0].name, 'Exact');
	assert.equal((await pull({ reports: { campaign: [v1ReportRow({})] } }, 'campaign'))[0].name, '(unnamed)');
	assert.equal((await pull({ campaigns, reports: { 'ad-group': [v1ReportRow({ name: 'AG' })] } }, 'ad-group'))[0].name, 'AG');
	assert.equal((await pull({ campaigns, reports: { 'ad-group': [v1ReportRow({})] } }, 'ad-group'))[0].name, '(unnamed)');
	assert.equal((await pull({ campaigns, reports: { keyword: [v1ReportRow({ text: 'kw', matchType: 'BROAD' })] } }, 'keyword'))[0].name, 'kw BROAD');
	assert.equal((await pull({ campaigns, reports: { keyword: [v1ReportRow({})] } }, 'keyword'))[0].name, '(unnamed)');
	assert.equal((await pull({ campaigns, reports: { 'search-term': [v1ReportRow({ searchTermText: 'free thing' })] } }, 'search-term'))[0].name, 'free thing');
	assert.equal((await pull({ campaigns, reports: { 'search-term': [v1ReportRow({ searchTermText: null })] } }, 'search-term'))[0].name, '(unnamed)', 'a TARGETED row reports no text');
});

test('each level reads its own ids off the metadata', async () => {
	const campaigns = [v1Campaign(1, 'C')];
	const [cp] = await pull({ reports: { campaign: [v1ReportRow({ id: 1, status: 'PAUSED' })] } }, 'campaign');
	assert.deepEqual([cp.campaignId, cp.adGroupId, cp.keywordId, cp.status], [1, null, null, 'PAUSED']);
	const [g] = await pull({ campaigns, reports: { 'ad-group': [v1ReportRow({ id: 10, campaignId: 1 })] } }, 'ad-group');
	assert.deepEqual([g.campaignId, g.adGroupId, g.keywordId], [1, 10, null]);
	const [k] = await pull({ campaigns, reports: { keyword: [v1ReportRow({ id: 100, campaignId: 1, adGroupId: 10 })] } }, 'keyword');
	assert.deepEqual([k.campaignId, k.adGroupId, k.keywordId], [1, 10, 100]);
	const [t] = await pull({ campaigns, reports: { 'search-term': [v1ReportRow({ campaignId: 1, adGroupId: 10, keyword: { id: 100 } })] } }, 'search-term');
	assert.deepEqual([t.campaignId, t.adGroupId, t.keywordId], [1, 10, 100], 'the matched keyword is nested in a search-term row');
	const [bare] = await pull({ campaigns, reports: { 'search-term': [v1ReportRow({})], 'ad-group': [] } }, 'search-term');
	assert.deepEqual([bare.campaignId, bare.adGroupId, bare.keywordId, bare.status], [null, null, null, '']);
	const [none] = await pull({ campaigns, reports: { 'ad-group': [v1ReportRow({})] } }, 'ad-group');
	assert.deepEqual([none.campaignId, none.adGroupId], [null, null]);
	const [kwNone] = await pull({ campaigns, reports: { keyword: [v1ReportRow({})] } }, 'keyword');
	assert.deepEqual([kwNone.adGroupId, kwNone.keywordId], [null, null]);
});

test('totals are read off totalMetrics, and the rates derive from them', async () => {
	const [row] = await pull({ reports: { campaign: [v1ReportRow({ id: 1 }, { spend: 10, taps: 20, installs: 4, impressions: 400, currency: 'EUR' })] } }, 'campaign');
	assert.deepEqual(
		{ spend: row.spend, taps: row.taps, installs: row.installs, currency: row.currency, cpi: row.cpi, cpt: row.cpt, ttr: row.ttr, cvr: row.conversionRate },
		{ spend: 10, taps: 20, installs: 4, currency: 'EUR', cpi: 2.5, cpt: 0.5, ttr: 0.05, cvr: 0.2 },
	);
});

test('installs are totalInstalls, else tap installs', async () => {
	const tapOnly = { id: 1 };
	const [row] = await pull({ reports: { campaign: [{ metadata: tapOnly, totalMetrics: { tapInstalls: 3 } }] } }, 'campaign');
	assert.equal(row.installs, 3);
});

test('a row with nothing in it at all still flattens, dividing by nothing rather than by zero', async () => {
	const [row] = await pull({ reports: { campaign: [{}] } }, 'campaign');
	assert.deepEqual(
		{ spend: row.spend, taps: row.taps, installs: row.installs, currency: row.currency, cpi: row.cpi, cpt: row.cpt, ttr: row.ttr, cvr: row.conversionRate },
		{ spend: 0, taps: 0, installs: 0, currency: 'USD', cpi: null, cpt: null, ttr: 0, cvr: 0 },
	);
});

test('a campaign report can be narrowed to one campaign', async () => {
	const { apple } = await against({ reports: { campaign: [v1ReportRow({ id: 1 }), v1ReportRow({ id: 2 })] } }, () => client.pullReport(ORG, 'campaign', { campaign: 2 }));
	assert.deepEqual(apple.calls[0].body.filters, [{ field: 'campaignId', operator: 'EQUALS', value: '2' }]);
	const open = await against({}, () => client.pullReport(ORG, 'campaign', {}));
	assert.equal('filters' in open.apple.calls[0].body, false, 'the one level Apple serves without a campaign');
});

test('a scoped report over an org with no campaigns refuses rather than reporting nothing', async () => {
	await assert.rejects(() => pull({ campaigns: [] }, 'keyword'), /org 555 has no campaigns to report on/);
	await assert.rejects(() => pull({ campaigns: [{ name: 'no id' }] }, 'keyword'), /has no campaigns to report on/, 'a campaign without an id is not one to ask about');
	await assert.rejects(() => against({ campaigns: [] }, () => client.reportRows(ORG, 'search-term', {})), /has no campaigns to mine/);
});

test('a scoped report can be narrowed to one ad group', async () => {
	const { apple } = await against({}, () => client.pullReport(ORG, 'keyword', { campaign: 7, adGroup: 70 }));
	assert.deepEqual(apple.calls.map((c) => c.path), ['reports/apps/keywords/query'], 'a named campaign is not looked up');
	assert.deepEqual(apple.calls[0].body.filters, [
		{ field: 'campaignId', operator: 'EQUALS', value: '7' },
		{ field: 'adGroupId', operator: 'EQUALS', value: '70' },
	]);
});

test('recent campaigns are the last N days, today included', async () => {
	const now = Date.parse('2026-12-08T12:00:00Z');
	const { apple } = await against({}, () => client.recentCampaigns(ORG, 7, now));
	assert.deepEqual(apple.calls[0].body.timeRange, { start: '2026-12-02', end: '2026-12-08', timeZone: 'ORTZ' });
	await against({}, () => client.recentCampaigns(ORG, 1));
});

// ── lists ───────────────────────────────────────────────────────────────────

test('lists are read through the v5 field names, and scoped by filter', async () => {
	const seed = {
		campaigns: [v1Campaign(1, 'C')],
		adGroups: [v1AdGroup(10, 1, 'AG', 0.75), v1AdGroup(20, 2, 'other campaign')],
		keywords: [v1Keyword(100, 10, 'kw', 'EXACT', 0.5), v1Keyword(200, 20, 'other', 'EXACT')],
	};
	const { result, apple } = await against(seed, async () => ({
		campaigns: await client.listCampaigns(ORG),
		groups: await client.listAdGroups(ORG, '1'),
		keywords: await client.listKeywords(ORG, '1', '10'),
	}));
	assert.deepEqual(result.campaigns[0].dailyBudgetAmount, { amount: '5.00', currency: 'USD' });
	assert.deepEqual(result.groups.map((g) => g.id), [10]);
	assert.deepEqual(result.groups[0].defaultBidAmount, { amount: '0.75', currency: 'USD' });
	assert.deepEqual(result.keywords.map((k) => [k.id, k.status]), [[100, 'ACTIVE']]);
	assert.deepEqual(apple.calls[1].body.filters, [{ field: 'campaignId', operator: 'EQUALS', value: 1 }]);
	assert.deepEqual(apple.calls[2].body.filters, [{ field: 'adGroupId', operator: 'EQUALS', value: 10 }]);
	assert.ok(apple.calls.every((c) => c.headers['X-AP-Context'] === `adAccountId=${ORG}`));
});

// ── writes ──────────────────────────────────────────────────────────────────

test('a campaign is created with the v1 body, and an update carries only what may change', async () => {
	const cp = { name: 'C', countriesOrRegions: ['US'], dailyBudget: 5, supplySources: ['APPSTORE_SEARCH_RESULTS'], billingEvent: 'TAPS', adChannelType: 'SEARCH', startTime: '2026-01-01' };
	const { result, apple } = await against({}, async () => {
		const made = await client.createCampaign(ORG, cp, '111', 'USD');
		await client.updateCampaign(ORG, made.id, { ...cp, dailyBudget: 9 }, '111', 'USD');
		return made;
	});
	assert.equal(result.id, 900);
	assert.deepEqual(wrote(apple), ['POST campaigns', 'PUT campaigns/900']);
	const update = apple.calls[1].body;
	for (const immutable of ['promotedObjectId', 'promotedObjectType', 'billingEvent', 'startTime', 'bidStrategy', 'adChannelType'])
		assert.equal(immutable in update, false, `${immutable} is not sent on an update`);
	assert.deepEqual(apple.state.campaigns[0].dailyBudget, { value: { amount: '9.00', currency: 'USD' } });
});

test('a write that answers with no object reads as one with no id', async () => {
	const seed = { answers: { 'POST campaigns': { result: [] } } };
	const { result } = await against(seed, () => client.createCampaign(ORG, { name: 'C', countriesOrRegions: [], dailyBudget: 1 }, '111', 'USD'));
	assert.deepEqual(result, {}, 'no id, which is what the caller checks');
});

test('a write Apple refuses is thrown with Apple\'s own words', async () => {
	const seed = { fail: { 'POST campaigns': { status: 400, body: { error: { code: 'VALIDATION_ERROR', details: [{ code: 'INVALID', message: 'bad budget', info: { field: 'dailyBudget' } }] } } } } };
	await assert.rejects(
		() => against(seed, () => client.createCampaign(ORG, { name: 'C', countriesOrRegions: [], dailyBudget: 1 }, '111', 'USD')),
		(err) => /\/campaigns failed/.test(err.message) && /bad budget \[dailyBudget\]/.test(err.hint),
	);
});

test('a write under --dry-run is never sent, and answers no object', async () => {
	setDryRun(true);
	try {
		const { result, apple } = await against({ campaigns: [v1Campaign(1, 'C')] }, async () => ({
			campaign: await client.createCampaign(ORG, { name: 'C', countriesOrRegions: [], dailyBudget: 1 }, '111', 'USD'),
			group: await client.createAdGroup(ORG, '1', { name: 'AG', defaultBidAmount: 1 }, 'USD'),
		}));
		assert.deepEqual(result, { campaign: null, group: null });
		assert.deepEqual(wrote(apple), []);
	} finally {
		setDryRun(false);
	}
});

test('a new ad group gets the default-product-page ad it needs to serve, reusing the creative', async () => {
	const dpp = { id: 4, creativeType: 'DEFAULT_PRODUCT_PAGE', destination: { parameters: { adamId: '111' } } };
	const { result, apple } = await against({ campaigns: [v1Campaign(1, 'C')], creatives: [dpp] }, () =>
		client.createAdGroup(ORG, '1', { name: 'AG', defaultBidAmount: 1, endTime: '2026-02-01', status: 'PAUSED' }, 'USD'));
	assert.equal(result.id, 900);
	assert.deepEqual(wrote(apple), ['POST adgroups', 'POST ads'], 'the existing creative is reused, not duplicated');
	assert.deepEqual(apple.calls.find((c) => c.path === 'ads').body, { name: 'AG · default', adGroupId: 900, creativeId: 4, status: 'ENABLED' });
	const group = apple.calls[0].body;
	assert.equal(group.endTime, '2026-02-01T00:00:00.000');
	assert.equal(group.status, 'PAUSED');
});

test('a default ad makes its creative when the account has none for this app', async () => {
	const elsewhere = { id: 4, creativeType: 'DEFAULT_PRODUCT_PAGE', destination: { parameters: { adamId: '999' } } };
	const deleted = { id: 5, creativeType: 'DEFAULT_PRODUCT_PAGE', deleted: true, destination: { parameters: { adamId: '111' } } };
	const { apple } = await against({ campaigns: [v1Campaign(1, 'C')], creatives: [elsewhere, deleted] }, () =>
		client.createAdGroup(ORG, '1', { name: 'AG', defaultBidAmount: 1 }, 'USD'));
	assert.deepEqual(wrote(apple), ['POST adgroups', 'POST creatives', 'POST ads']);
	assert.deepEqual(apple.calls.find((c) => c.path === 'creatives').body.destination.parameters, { adamId: '111' });
});

test('an ad group that binds a product page skips the default ad; one whose campaign names no app warns', async () => {
	const { apple } = await against({ campaigns: [v1Campaign(1, 'C')] }, () =>
		client.createAdGroup(ORG, '1', { name: 'AG', defaultBidAmount: 1, productPage: { name: 'Runners' } }, 'USD'));
	assert.deepEqual(wrote(apple), ['POST adgroups'], 'the binding makes the ad, so sync does not make two');

	const { out } = await capture(() => against({ campaigns: [{ id: 1, name: 'C' }] }, (a) => client.createAdGroup(ORG, '1', { name: 'AG', defaultBidAmount: 1 }, 'USD').then(() => a)));
	assert.match(out, /campaign 1 names no app — ad group 900 has no ad/);

	const noId = await against({ campaigns: [v1Campaign(1, 'C')], answers: { 'POST adgroups': { result: {} } } }, () =>
		client.createAdGroup(ORG, '1', { name: 'AG', defaultBidAmount: 1 }, 'USD'));
	assert.deepEqual(wrote(noId.apple), ['POST adgroups'], 'no id, nothing to attach an ad to');
});

test('a default ad under --dry-run stops at the creative it would have made', async () => {
	const apple = fakeAds({ campaigns: [v1Campaign(1, 'C')], answers: { 'POST adgroups': { result: { id: 77 } } } });
	// The ad group itself is answered for; the dry run starts after it.
	await withFetch(apple.fetch, async () => {
		const real = await client.createAdGroup(ORG, '1', { name: 'AG', defaultBidAmount: 1, productPage: {} }, 'USD');
		assert.equal(real.id, 77);
	});
	setDryRun(true);
	try {
		const { out } = await capture(() => withFetch(apple.fetch, () => client.bindProductPage(ORG, '111', '1', '77', { name: 'Runners', slug: 'runners' }, { pages: [{ id: 'pp-1', name: 'Runners' }] })));
		assert.match(out, /\[dry-run\] POST \/v1\/creatives/);
	} finally {
		setDryRun(false);
	}
});

test('ad groups and keywords update and pause in place', async () => {
	const seed = { adGroups: [v1AdGroup(10, 1, 'AG')], keywords: [v1Keyword(100, 10, 'kw', 'EXACT'), v1Keyword(101, 10, 'kw2', 'EXACT')] };
	const { apple } = await against(seed, async () => {
		await client.updateAdGroup(ORG, '1', 10, { name: 'AG', defaultBidAmount: 1.5 }, 'USD');
		await client.pauseAdGroup(ORG, '1', 10);
		await client.pauseKeywords(ORG, '1', '10', ['100', '101']);
	});
	assert.deepEqual(wrote(apple), ['PUT adgroups/10', 'PUT adgroups/10', 'POST keywords/bulk-update']);
	assert.equal('pricingModel' in apple.calls[0].body, false);
	assert.deepEqual(apple.calls[2].body.items.map((i) => i.data), [{ id: '100', status: 'PAUSED' }, { id: '101', status: 'PAUSED' }], 'a pause sets the status and nothing else');
	assert.deepEqual(apple.state.keywords.map((k) => k.status), ['PAUSED', 'PAUSED']);
	assert.equal(apple.state.adGroups[0].status, 'PAUSED');
});

test('a keyword is priced from bid or bidAmount, and an update without either carries no bid', async () => {
	const { result, apple } = await against({ keywords: [v1Keyword(1, 10, 'x', 'EXACT')] }, async () => ({
		made: await client.createKeywords(ORG, '1', '10', [{ text: 'k', matchType: 'EXACT', bidAmount: 1.5 }, { text: 'free', matchType: 'BROAD' }], 'USD'),
		updated: await client.updateKeywords(ORG, '1', '10', [{ id: 1, bidAmount: 2 }, { id: 1 }]),
	}));
	assert.deepEqual(apple.calls[0].body.items.map((i) => i.data), [
		{ adGroupId: 10, text: 'k', matchType: 'EXACT', bid: { amount: '1.50', currency: 'USD' }, status: 'ENABLED' },
		{ adGroupId: 10, text: 'free', matchType: 'BROAD', bid: { amount: '0.00', currency: 'USD' }, status: 'ENABLED' },
	]);
	assert.deepEqual(result.made.map((k) => k.status), ['ACTIVE', 'ACTIVE'], 'what came back reads in plan vocabulary');
	assert.deepEqual(apple.calls[1].body.items.map((i) => i.data), [
		{ id: 1, bid: { amount: '2.00', currency: 'USD' }, status: 'ENABLED' },
		{ id: 1, status: 'ENABLED' },
	]);
});

test('ensureAdGroup updates the one that is already there instead of creating a second', async () => {
	const seed = { campaigns: [v1Campaign(1, 'C')], adGroups: [v1AdGroup(10, 1, 'EX · core')] };
	const { result, apple } = await against(seed, () => client.ensureAdGroup(ORG, '1', [{ id: 10, name: 'EX · core' }], { name: 'EX · core', defaultBidAmount: 1 }, 'USD'));
	assert.deepEqual({ id: result.group.id, created: result.created }, { id: 10, created: false });
	assert.deepEqual(wrote(apple), ['PUT adgroups/10']);

	const made = await against(seed, () => client.ensureAdGroup(ORG, '1', [], { name: 'EX · new', defaultBidAmount: 1 }, 'USD'));
	assert.equal(made.result.created, true);
});

test('ensureKeywords creates what is missing, reprices what is there, and skips an empty list', async () => {
	const seed = { keywords: [v1Keyword(100, 10, 'here', 'EXACT')] };
	const empty = await against(seed, () => client.ensureKeywords(ORG, '1', '10', [], 'USD'));
	assert.deepEqual(empty.result, { created: 0, updated: 0 });
	assert.equal(empty.apple.calls.length, 0);
	const { result, apple } = await against(seed, () => client.ensureKeywords(ORG, '1', '10', [{ text: 'here', matchType: 'EXACT', bid: 2 }, { text: 'new', matchType: 'EXACT', bid: 1 }], 'USD'));
	assert.deepEqual(result, { created: 1, updated: 1 });
	assert.deepEqual(wrote(apple), ['POST keywords/bulk-create', 'POST keywords/bulk-update']);
	const only = await against(seed, () => client.ensureKeywords(ORG, '1', '10', [{ text: 'new', matchType: 'EXACT', bid: 1 }], 'USD'));
	assert.deepEqual(wrote(only.apple), ['POST keywords/bulk-create']);
});

test('ensureNegatives adds only what the campaign lacks, and reads only campaign-level ones', async () => {
	const seed = { negatives: [{ id: 1, campaignId: 1, text: 'free', matchType: 'EXACT', status: 'ENABLED' }, { id: 2, campaignId: 1, adGroupId: 10, text: 'cheap', matchType: 'EXACT' }] };
	assert.equal((await against(seed, () => client.ensureNegatives(ORG, '1', []))).result, 0);
	assert.equal((await against(seed, () => client.ensureNegatives(ORG, '1', [{ text: 'free', matchType: 'EXACT' }]))).result, 0);
	const { result, apple } = await against(seed, () => client.ensureNegatives(ORG, '1', [{ text: 'cheap', matchType: 'EXACT' }]));
	assert.equal(result, 1, 'an ad-group-level negative does not cover the campaign');
	assert.deepEqual(apple.calls[0].body.filters, [
		{ field: 'campaignId', operator: 'EQUALS', value: 1 },
		{ field: 'adGroupId', operator: 'IS_NULL', value: null },
	]);
	assert.deepEqual(apple.calls[1].body.items[0].data, { campaignId: 1, text: 'cheap', matchType: 'EXACT', status: 'ENABLED' });
});

// ── product pages ───────────────────────────────────────────────────────────

const PAGE = { name: 'Runners', slug: 'runners' };
const pages = [{ id: 'pp-5', adamId: 111, name: 'Runners' }];

test('bindProductPage refuses a page Apple does not have, or has without an id', async () => {
	const { result, apple } = await against({ productPages: [] }, () => client.bindProductPage(ORG, '111', '1', '10', PAGE, {}));
	assert.equal(result, false);
	assert.deepEqual(apple.calls[0].body.filters, [{ field: 'adamId', operator: 'EQUALS', value: 111 }]);
	assert.equal((await against({ productPages: [{ name: 'Runners' }] }, () => client.bindProductPage(ORG, '111', '1', '10', PAGE, {}))).result, false);
});

test('a page is bound by a CPP creative and an ad, pausing whatever else was enabled', async () => {
	const seed = { productPages: pages, ads: [{ id: 8, adGroupId: 10, creativeId: 4, status: 'ENABLED', name: 'default' }, { id: 7, adGroupId: 10, creativeId: 3, status: 'PAUSED' }, { id: 6, adGroupId: 10, creativeId: 2, status: 'ENABLED', deleted: true }] };
	const cache = {};
	const { result, apple } = await against(seed, () => client.bindProductPage(ORG, '111', '1', '10', PAGE, cache));
	assert.equal(result, true);
	assert.deepEqual(wrote(apple), ['POST creatives', 'PUT ads/8', 'POST ads']);
	assert.deepEqual(apple.calls.find((c) => c.path === 'creatives').body, {
		name: 'Runners · CPP', creativeType: 'CUSTOM_PRODUCT_PAGE', creativeSpec: {},
		destination: { destinationType: 'APP_STORE_PRODUCT_PAGE', parameters: { adamId: '111', productPageId: 'pp-5' } },
	});
	assert.equal(cache.creatives.length, 1, 'the new creative is remembered for the next ad group');
});

test('a page already bound is left alone, and a paused binding is re-enabled', async () => {
	const cpp = { id: 9, creativeType: 'CUSTOM_PRODUCT_PAGE', destination: { parameters: { adamId: '111', productPageId: 'pp-5' } } };
	const bound = await against({ productPages: pages, creatives: [cpp], ads: [{ id: 1, adGroupId: 10, creativeId: 9, status: 'ENABLED' }] }, () =>
		client.bindProductPage(ORG, '111', '1', '10', PAGE, {}));
	assert.equal(bound.result, true);
	assert.deepEqual(wrote(bound.apple), []);

	const paused = await against({ productPages: pages, creatives: [cpp], ads: [{ id: 1, adGroupId: 10, creativeId: 9, status: 'PAUSED' }] }, () =>
		client.bindProductPage(ORG, '111', '1', '10', PAGE, {}));
	assert.deepEqual(wrote(paused.apple), ['PUT ads/1']);
	assert.equal(paused.apple.state.ads[0].status, 'ENABLED');
});

test('the page list and creatives are read once per sync, not once per ad group', async () => {
	const cache = {};
	const { apple } = await against({ productPages: pages }, async () => {
		await client.bindProductPage(ORG, '111', '1', '10', PAGE, cache);
		await client.bindProductPage(ORG, '111', '1', '11', PAGE, cache);
	});
	assert.equal(apple.calls.filter((c) => c.path === 'product-pages/query').length, 1);
	assert.equal(apple.calls.filter((c) => c.path === 'creatives/query').length, 1);
	assert.equal(apple.calls.filter((c) => c.method === 'POST' && c.path === 'creatives').length, 1, 'one creative, two ads');
});

// ── readAccount ─────────────────────────────────────────────────────────────

test('readAccount skips a campaign or ad group Apple returned without an id', async () => {
	const seed = { campaigns: [{ name: 'no id' }, v1Campaign(1, 'C')], adGroups: [{ campaignId: 1, name: 'no id' }, v1AdGroup(10, 1, 'AG')] };
	const { result } = await against(seed, () => client.readAccount(ORG, { performance: false }));
	assert.equal(result.campaigns.length, 1);
	assert.equal(result.campaigns[0].adGroups.length, 1);
});

test('readAccount attaches performance to the objects it can match, by id', async () => {
	const seed = {
		campaigns: [v1Campaign(1, 'C')],
		adGroups: [v1AdGroup(10, 1, 'AG')],
		keywords: [v1Keyword(100, 10, 'kw', 'EXACT'), v1Keyword(101, 10, 'unreported', 'EXACT')],
		reports: {
			campaign: [v1ReportRow({ id: 1, name: 'C' }, { spend: 5, taps: 10 })],
			'ad-group': [v1ReportRow({ id: 10, campaignId: 1, name: 'renamed since' })],
			keyword: [v1ReportRow({ id: 100, campaignId: 1, adGroupId: 10, text: 'kw', matchType: 'EXACT' })],
		},
	};
	const { result } = await against(seed, () => client.readAccount(ORG, { performance: true, from: '2026-01-01', to: '2026-01-31' }));
	const [cp] = result.campaigns;
	assert.equal(cp.performance.spend, 5);
	assert.equal(cp.adGroups[0].performance.name, 'renamed since', 'joined by id, so a rename does not orphan the numbers');
	assert.ok(cp.adGroups[0].keywords[0].performance);
	assert.equal(cp.adGroups[0].keywords[1].performance, undefined);
});

test('readAccount over an empty account asks for no report; a failed report is no performance', async () => {
	const empty = await against({ campaigns: [] }, () => client.readAccount(ORG));
	assert.deepEqual(empty.result, { campaigns: [] });
	assert.equal(empty.apple.calls.filter((c) => c.path.startsWith('reports/')).length, 0);

	const seed = { campaigns: [v1Campaign(1, 'C')], reports: { campaign: [v1ReportRow({ name: 'C' })] }, fail: { 'reports/apps/adgroups/query': { status: 500 } } };
	const { result } = await against(seed, () => client.readAccount(ORG));
	assert.equal(result.campaigns[0].performance, undefined, 'a row with no campaign id matches nothing');
});
