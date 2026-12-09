// `ship ads popularity` — Apple's search-term popularity leaderboard. The fake
// board below answers the way the live endpoint did on 2026-12-08: rows under
// `result.rows`, at most 500 a page, and `searchTerm CONTAINS` as a substring
// filter over the genre's top 500.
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

const pop = await import('../src/lib/ads-popularity.mjs');
const { run } = await import('../src/commands/ads.mjs');

const row = (week, searchTerm, rank, score = 80 - rank) => ({
	week, countryOrRegion: 'US', genre: 'PRODUCTIVITY_UTILITIES', searchTerm, rankInGenre: rank,
	searchPopularityInGenre: 100 - rank, searchPopularity1to100: score, searchPopularity1to5: Math.max(1, Math.ceil(score / 20)),
});

/** Two weeks of a board; `size` terms each, with `climber` jumping 20 places. */
function board(size = 3) {
	const rows = [];
	for (let i = 1; i <= size; i += 1) rows.push(row('2026-11-22', `term ${i}`, i));
	for (let i = 1; i <= size; i += 1) rows.push(row('2026-11-29', `term ${i}`, i));
	return rows;
}

/** A fetch that serves `rows` as the endpoint would, and records each body. */
function fakeBoard(rows) {
	const bodies = [];
	const fetch = async (url, init) => {
		assert.match(String(url), /\/v1\/insights\/apps\/search-term-popularity\/query$/);
		const body = JSON.parse(init.body);
		bodies.push({ body, headers: init.headers });
		const needle = body.filters.find((f) => f.field === 'searchTerm')?.value;
		const hits = rows.filter((r) => !needle || r.searchTerm.includes(needle));
		const { offset, pageSize } = body.pagination;
		return json({ result: { rows: hits.slice(offset, offset + pageSize) }, pagination: { offset, pageSize } });
	};
	return { fetch, bodies };
}

// ── pure ────────────────────────────────────────────────────────────────────

test('a genre is read from whatever the user typed, App Store names included', () => {
	assert.equal(pop.genreOf('PRODUCTIVITY_UTILITIES'), 'PRODUCTIVITY_UTILITIES');
	assert.equal(pop.genreOf('utilities'), 'PRODUCTIVITY_UTILITIES');
	assert.equal(pop.genreOf('Health & Fitness'), 'HEALTH_FITNESS');
	assert.equal(pop.genreOf(' food-drink '), 'FOOD_DRINK');
	assert.equal(pop.genreOf('books'), 'NEW_PUBLICATION');
	assert.equal(pop.genreOf('nope'), null);
	assert.equal(pop.genreOf(''), null);
	assert.equal(pop.genreOf(42), null);
});

test('requireGenre takes the flag over the config, and refuses with the list', () => {
	assert.equal(pop.requireGenre('games', 'travel'), 'GAMES');
	assert.equal(pop.requireGenre(undefined, 'travel'), 'TRAVEL');
	assert.throws(() => pop.requireGenre(undefined, null), (err) => /needs a genre/.test(err.message) && /PRODUCTIVITY_UTILITIES/.test(err.hint));
	assert.throws(() => pop.requireGenre('nope', null), /"nope" is not an Apple Ads popularity genre/);
});

test('the window is the last complete weeks, Sunday to Saturday, never the one in progress', () => {
	const tuesday = Date.parse('2026-12-08T12:00:00Z');
	assert.deepEqual(pop.popularityWindow({ now: tuesday }), { start: '2026-11-22', end: '2026-12-05', granularity: 'WEEKLY_SUN_SAT' });
	const saturday = Date.parse('2026-12-05T23:00:00Z');
	assert.deepEqual(pop.popularityWindow({ now: saturday }), { start: '2026-11-15', end: '2026-11-28', granularity: 'WEEKLY_SUN_SAT' }, 'a Saturday is not over yet');
	const sunday = Date.parse('2026-12-06T01:00:00Z');
	assert.equal(pop.popularityWindow({ now: sunday }).end, '2026-12-05');
	assert.equal(pop.popularityWindow({ now: tuesday, count: 1 }).start, '2026-11-29');
});

test('the monthly window is the last complete calendar months', () => {
	assert.deepEqual(pop.popularityWindow({ monthly: true, now: Date.parse('2026-12-08T00:00:00Z') }), { start: '2026-10-01', end: '2026-11-30', granularity: 'MONTHLY' });
	assert.deepEqual(pop.popularityWindow({ monthly: true, now: Date.parse('2026-01-15T00:00:00Z') }), { start: '2025-11-01', end: '2025-12-31', granularity: 'MONTHLY' }, 'across a year');
	pop.popularityWindow();
});

test('the body puts granularity inside timeRange, and adds CONTAINS only when asked', () => {
	const window = { start: '2026-11-22', end: '2026-12-05', granularity: 'WEEKLY_SUN_SAT' };
	const plain = pop.popularityBody({ genre: 'GAMES', country: 'gb', window });
	assert.deepEqual(plain, {
		timeRange: window,
		filters: [{ field: 'genre', operator: 'EQUALS', value: 'GAMES' }, { field: 'countryOrRegion', operator: 'EQUALS', value: 'GB' }],
		pagination: { offset: 0, pageSize: 500 },
	});
	const narrowed = pop.popularityBody({ genre: 'GAMES', country: 'US', contains: 'car', window, offset: 500 });
	assert.deepEqual(narrowed.filters[2], { field: 'searchTerm', operator: 'CONTAINS', value: 'car' });
	assert.equal(narrowed.pagination.offset, 500);
});

test('rows read week or month, and drop anything that is not a term', () => {
	assert.deepEqual(pop.popularityRows(null), []);
	assert.deepEqual(pop.popularityRows({ result: {} }), []);
	const rows = pop.popularityRows({ result: { rows: [{ month: '2026-11', searchTerm: 'vpn', rankInGenre: 2, searchPopularityInGenre: 99, searchPopularity1to100: 90, searchPopularity1to5: 5 }, { week: '2026-11-22' }, null, { searchTerm: 'bare' }] } });
	assert.deepEqual(rows[0], { period: '2026-11', term: 'vpn', rank: 2, inGenre: 99, score: 90, tier: 5 });
	assert.deepEqual(rows[1], { period: '', term: 'bare', rank: 0, inGenre: 0, score: 0, tier: 0 });
	assert.equal(rows.length, 2);
});

test('movers compare the latest period with the one before', () => {
	const rows = pop.popularityRows({ result: { rows: [
		row('2026-11-22', 'steady', 1), row('2026-11-29', 'steady', 1),
		row('2026-11-22', 'climber', 30), row('2026-11-29', 'climber', 2),
		row('2026-11-22', 'faller', 3), row('2026-11-29', 'faller', 9),
		row('2026-11-29', 'newcomer', 5),
		row('2026-11-22', 'gone', 4),
	] } });
	const { latest, previous, terms } = pop.movers(rows);
	assert.equal(latest, '2026-11-29');
	assert.equal(previous, '2026-11-22');
	assert.deepEqual(terms.map((t) => [t.term, t.change]), [['steady', 0], ['climber', 28], ['newcomer', null], ['faller', -6]]);
	assert.equal(terms.find((t) => t.term === 'faller').previousRank, 3);

	const single = pop.movers(pop.popularityRows({ result: { rows: [row('2026-11-29', 'only', 1)] } }));
	assert.equal(single.previous, null);
	assert.equal(single.terms[0].change, null);
	assert.deepEqual(pop.movers([]), { latest: null, previous: null, terms: [] });
});

test('pullPopularity pages 500 at a time until a short page', async () => {
	const rows = [];
	for (let i = 1; i <= 500; i += 1) rows.push(row('2026-11-22', `t${i}`, i), row('2026-11-29', `t${i}`, i));
	const fake = fakeBoard(rows);
	const window = pop.popularityWindow({ now: Date.parse('2026-12-08T00:00:00Z') });
	const out = await pop.pullPopularity('555', { genre: 'GAMES', country: 'US', window }, { fetch: fake.fetch });
	assert.equal(out.length, 1000);
	assert.deepEqual(fake.bodies.map((b) => b.body.pagination.offset), [0, 500, 1000]);
	assert.equal(fake.bodies[0].headers['X-AP-Context'], 'adAccountId=555');

	const capped = await pop.pullPopularity('555', { genre: 'GAMES', country: 'US', window }, { fetch: fakeBoard(rows).fetch, max: 500 });
	assert.equal(capped.length, 500);
});

// ── command ─────────────────────────────────────────────────────────────────

/** @param {object} flags @param {object[]} rows @param {object} [config] */
async function popularity(flags, rows = board(), config = { ads: { orgId: '555', genre: 'utilities' } }) {
	const dir = await repo({ config, prefix: 'ship-pop-' });
	const fake = fakeBoard(rows);
	const { result, out } = await capture(() => inDir(dir, () => withFetch(fake.fetch, () => run({ args: ['popularity'], flags }))));
	return { code: result, out, bodies: fake.bodies };
}

test('popularity prints the board with each term\'s move', async () => {
	const rows = [row('2026-11-22', 'chatgpt', 1), row('2026-11-29', 'chatgpt', 1), row('2026-11-22', 'outlook', 12), row('2026-11-29', 'outlook', 2), row('2026-11-22', 'grok', 2), row('2026-11-29', 'grok', 3), row('2026-11-29', 'newbie', 4)];
	const { code, out, bodies } = await popularity({}, rows);
	assert.equal(code, 0);
	assert.match(out, /Search term popularity · PRODUCTIVITY_UTILITIES · US/);
	assert.match(out, /2026-11-29 vs 2026-11-22/);
	assert.match(out, /outlook\s+▲10/);
	assert.match(out, /grok\s+▼1/);
	assert.match(out, /newbie\s+new/);
	assert.match(out, /4 terms · 1 up 10\+ places · 1 new to the board/);
	assert.equal(bodies[0].body.filters[0].value, 'PRODUCTIVITY_UTILITIES', 'ads.genre is read from the config');
});

test('popularity --top trims the table and says how many more there are', async () => {
	const { out } = await popularity({ top: 2 }, board(5));
	assert.match(out, /3 more — --top 5, or --json/);
});

test('popularity --contains narrows, and says so when nothing on the board matches', async () => {
	const hit = await popularity({ contains: ' Term 2 ', genre: 'games', country: 'gb' });
	assert.deepEqual(hit.bodies[0].body.filters, [
		{ field: 'genre', operator: 'EQUALS', value: 'GAMES' },
		{ field: 'countryOrRegion', operator: 'EQUALS', value: 'GB' },
		{ field: 'searchTerm', operator: 'CONTAINS', value: 'term 2' },
	]);
	assert.match(hit.out, /terms containing "term 2"/);

	const miss = await popularity({ contains: 'oil change' });
	assert.equal(miss.code, 0);
	assert.match(miss.out, /no term containing "oil change" is in this genre's top 500/);

	const empty = await popularity({}, []);
	assert.match(empty.out, /Apple returned no rows for this genre and storefront/);
});

test('popularity --seeds prints one comma list for aso harvest, and fails when empty', async () => {
	const { code, out } = await popularity({ seeds: true });
	assert.equal(code, 0);
	assert.equal(out, 'term 1,term 2,term 3\n');
	assert.equal((await popularity({ seeds: true, contains: 'zzz' })).code, 1);
});

test('popularity --monthly asks for months; --json carries the window and the movers', async () => {
	const monthly = await popularity({ monthly: true }, [{ ...row('', 'vpn', 1), week: undefined, month: '2026-11' }]);
	assert.equal(monthly.bodies[0].body.timeRange.granularity, 'MONTHLY');
	assert.doesNotMatch(monthly.out, / vs /, 'one period, nothing to compare');
	assert.doesNotMatch(monthly.out, /new to the board/);

	const { out } = await popularity({ json: true });
	const parsed = JSON.parse(out);
	assert.equal(parsed.genre, 'PRODUCTIVITY_UTILITIES');
	assert.equal(parsed.window.granularity, 'WEEKLY_SUN_SAT');
	assert.equal(parsed.terms.length, 3);
	assert.equal(parsed.terms[0].change, 0);
});

test('popularity without a genre refuses before calling Apple', async () => {
	const { bodies } = await popularity({}, board(), { ads: { orgId: '555' } }).catch((err) => {
		assert.match(err.message, /needs a genre/);
		return { bodies: [] };
	});
	assert.equal(bodies.length, 0);
});
