// `ship ads share` — impression share per search term. Rows are the shape
// `POST /v1/insights/apps/impression-share/query` answered live on 2026-12-08.
import assert from 'node:assert/strict';
import test from 'node:test';
import { capture, fakeBins, fakeHome, inDir, json, repo, setBin, withFetch } from './fixtures/cmd.mjs';

await fakeHome();
await fakeBins(['asc']);
setBin('asc', [
	['ads auth status --output json', { out: { active: { org_id: '555', profile: 'demo' } } }],
	['ads auth status', { out: 'Active auth: demo\n' }],
	['ads auth token', { out: { access_token: 'tok' } }],
]);

const share = await import('../src/lib/ads-share.mjs');
const { run } = await import('../src/commands/ads.mjs');

const row = (week, searchTerm, rank, low, high = low, extra = {}) => ({
	week, searchTerm, rank, lowImpressionShare: low, highImpressionShare: high,
	countryOrRegion: 'US', promotedObjectId: 111, appName: 'Demo', searchPopularity1to5: 2, ...extra,
});
const WINDOW = { start: '2026-08-23', end: '2026-09-19', granularity: 'WEEKLY_SUN_SAT' };

// ── pure ────────────────────────────────────────────────────────────────────

test('the body filters by app and storefront only when it has them', () => {
	assert.deepEqual(share.shareBody({ window: WINDOW }), { timeRange: WINDOW, pagination: { offset: 0, pageSize: 1000 } });
	assert.deepEqual(share.shareBody({ window: WINDOW, adamId: '111', country: 'gb', offset: 1000 }), {
		timeRange: WINDOW,
		filters: [{ field: 'promotedObjectId', operator: 'IN', value: [111] }, { field: 'countryOrRegion', operator: 'EQUALS', value: 'GB' }],
		pagination: { offset: 1000, pageSize: 1000 },
	});
});

test('rows read week or day, keep a null rank, and drop anything without a term', () => {
	assert.deepEqual(share.shareRows(undefined), []);
	assert.deepEqual(share.shareRows({ result: {} }), []);
	const rows = share.shareRows({ result: { rows: [row('2026-09-13', 'mechanic', 6, 0.02), { day: '2026-09-07', searchTerm: 'bare' }, { week: 'x' }, null] } });
	assert.deepEqual(rows[0], { period: '2026-09-13', term: 'mechanic', country: 'US', app: 'Demo', rank: 6, tier: 2, low: 0.02, high: 0.02 });
	assert.deepEqual(rows[1], { period: '2026-09-07', term: 'bare', country: '', app: '', rank: null, tier: 0, low: 0, high: 0 });
	assert.equal(rows.length, 2);
	assert.equal(share.shareRows({ result: { rows: [{ searchTerm: 'p' }] } })[0].period, '');
});

test('a verdict separates never entering from entering and losing', () => {
	const r = (rank, high) => ({ period: '', term: '', country: '', app: '', tier: 0, low: high, rank, high });
	assert.equal(share.shareVerdict(r(null, 0)), 'not shown');
	assert.equal(share.shareVerdict(r(5, 0.04)), 'losing');
	assert.equal(share.shareVerdict(r(null, 0.04)), 'losing', 'a share without a rank still entered');
	assert.equal(share.shareVerdict(r(2, 0.1)), '');
});

test('a term is summarised by its latest week and its average, highest share first', () => {
	const rows = share.shareRows({ result: { rows: [
		row('2026-09-13', 'wash', 3, 0.1), row('2026-08-23', 'wash', 2, 0.23), row('2026-09-06', 'wash', 2, 0.29),
		row('2026-09-06', 'gone', null, 0), row('2026-09-13', 'top', 1, 0.4, 0.5),
		row('2026-09-13', 'wash', 3, 0.05, 0.05, { countryOrRegion: 'GB' }), row('2026-09-13', 'also', 1, 0.4, 0.5),
	] } });
	const terms = share.summariseShare(rows);
	assert.deepEqual(terms.map((t) => `${t.term}/${t.country}`), ['also/US', 'top/US', 'wash/US', 'wash/GB', 'gone/US']);
	const wash = terms.find((t) => t.term === 'wash' && t.country === 'US');
	assert.equal(wash.latest.period, '2026-09-13');
	assert.equal(wash.periods, 3);
	assert.ok(Math.abs(wash.average - (0.1 + 0.23 + 0.29) / 3) < 1e-9);
	assert.equal(terms.at(-1).verdict, 'not shown');
});

test('pullShare pages a thousand at a time until a short page, and stops at the cap', async () => {
	const rows = Array.from({ length: 1500 }, (_, i) => row('2026-09-13', `t${i}`, 1, 0.1));
	const offsets = [];
	const fetch = async (_url, init) => {
		const { pagination } = JSON.parse(init.body);
		offsets.push(pagination.offset);
		return json({ result: { rows: rows.slice(pagination.offset, pagination.offset + pagination.pageSize) } });
	};
	assert.equal((await share.pullShare('555', { window: WINDOW }, { fetch })).length, 1500);
	assert.deepEqual(offsets, [0, 1000]);
	assert.equal((await share.pullShare('555', { window: WINDOW }, { fetch, max: 1000 })).length, 1000);
});

// ── command ─────────────────────────────────────────────────────────────────

/** @param {object} flags @param {object[]} rows */
async function shareCmd(flags, rows) {
	const dir = await repo({ config: { asc: { appId: 111 }, ads: { orgId: '555' } }, prefix: 'ship-share-' });
	const bodies = [];
	const fetch = async (url, init) => {
		assert.match(String(url), /\/v1\/insights\/apps\/impression-share\/query$/);
		bodies.push(JSON.parse(init.body));
		return json({ result: { rows } });
	};
	const { result, out } = await capture(() => inDir(dir, () => withFetch(fetch, () => run({ args: ['share'], flags }))));
	return { code: result, out, bodies };
}

test('share prints each term with its band, rank and verdict', async () => {
	const rows = [row('2026-09-13', 'take 5 car wash', 3, 0.1), row('2026-09-13', 'mechanic', 6, 0.02, 0.04), row('2026-09-13', 'car detailing', null, 0)];
	const { code, out, bodies } = await shareCmd({ to: '2026-09-19' }, rows);
	assert.equal(code, 0);
	assert.match(out, /Impression share · 2026-08-23 → 2026-09-19/);
	assert.match(out, /take 5 car wash\s+US\s+10%\s+10%\s+3/);
	assert.match(out, /mechanic\s+US\s+2%–4%\s+4%\s+6\s+2\/5\s+1\s+losing/);
	assert.match(out, /car detailing\s+US\s+0%\s+0%\s+—.*not shown/);
	assert.match(out, /3 terms · 1 under 10% share · 1 not shown/);
	assert.deepEqual(bodies[0].timeRange, WINDOW);
	assert.deepEqual(bodies[0].filters, [{ field: 'promotedObjectId', operator: 'IN', value: [111] }], 'scoped to the app in ship.config.json');
});

test('share caps the window at four weeks, narrows by storefront, and trims with --top', async () => {
	const rows = [row('2026-09-13', 'a', 1, 0.5), row('2026-09-13', 'b', 1, 0.4)];
	const { out, bodies } = await shareCmd({ to: '2026-09-19', weeks: 9, country: 'gb', top: 1 }, rows);
	assert.equal(bodies[0].timeRange.start, '2026-08-23', 'Apple refuses more than 28 days');
	assert.deepEqual(bodies[0].filters[1], { field: 'countryOrRegion', operator: 'EQUALS', value: 'GB' });
	assert.match(out, /1 more — --top 2, or --json/);
	assert.equal((await shareCmd({ to: '2026-09-19', weeks: 1 }, [])).bodies[0].timeRange.start, '2026-09-13');
});

test('share says so when nothing showed, emits --json, and refuses a bad --to', async () => {
	const empty = await shareCmd({}, []);
	assert.match(empty.out, /no search term showed your ads in this window/);
	const { out } = await shareCmd({ json: true, to: '2026-09-19' }, [row('2026-09-13', 'a', 1, 0.5)]);
	const parsed = JSON.parse(out);
	assert.equal(parsed.window.end, '2026-09-19');
	assert.equal(parsed.terms[0].term, 'a');
	await assert.rejects(() => shareCmd({ to: 'nope' }, []), /--to "nope" is not a date/);
});
