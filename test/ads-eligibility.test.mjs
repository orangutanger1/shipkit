// The eligibility gate `ads sync` runs before its first write. Rows are the
// shape `POST /v1/eligibilities/apps/query` answered live on 2026-12-08.
import assert from 'node:assert/strict';
import test from 'node:test';
import { capture, fakeBins, fakeHome, setBin } from './fixtures/cmd.mjs';

await fakeHome();
await fakeBins(['asc']);
setBin('asc', [['ads auth token', { out: { access_token: 'tok' } }]]);
const { eligibilityGate, ineligibleTargets, pullEligibility } = await import('../src/lib/ads-eligibility.mjs');

const row = (countryOrRegion, supplyPlacement, deviceClass, state) => ({ adamId: 111, supplySource: 'APPSTORE', minAge: 18, countryOrRegion, supplyPlacement, deviceClass, state });
const ROWS = [
	row('US', 'APPSTORE_SEARCH_RESULTS', 'IPHONE', 'ELIGIBLE'),
	row('US', 'APPSTORE_TODAY_TAB', 'IPAD', 'INELIGIBLE'),
	row('US', 'APPSTORE_TODAY_TAB', 'IPHONE', 'ELIGIBLE'),
	row('DE', 'APPSTORE_SEARCH_RESULTS', 'IPHONE', 'INELIGIBLE'),
	row('DE', 'APPSTORE_SEARCH_RESULTS', 'IPAD', 'INELIGIBLE'),
];

test('a target is fine when either device class may serve it', () => {
	assert.deepEqual(ineligibleTargets([{ name: 'A', countriesOrRegions: ['US'], supplySources: ['APPSTORE_SEARCH_RESULTS', 'APPSTORE_TODAY_TAB'] }], ROWS), []);
});

test('an ineligible storefront and one Apple does not list are both blocked, and say which', () => {
	const blocked = ineligibleTargets([{ name: 'A', countriesOrRegions: ['DE', 'XX'], supplySources: ['APPSTORE_SEARCH_RESULTS'] }], ROWS);
	assert.deepEqual(blocked, [
		{ campaign: 'A', country: 'DE', placement: 'APPSTORE_SEARCH_RESULTS', verdict: 'ineligible' },
		{ campaign: 'A', country: 'XX', placement: 'APPSTORE_SEARCH_RESULTS', verdict: 'not offered' },
	]);
});

test('a paused campaign is not checked; a plan with no placements means search results', () => {
	assert.deepEqual(ineligibleTargets([{ name: 'P', status: 'PAUSED', countriesOrRegions: ['XX'] }], ROWS), []);
	assert.deepEqual(ineligibleTargets([{ name: 'S', countriesOrRegions: ['DE'] }], ROWS).map((b) => b.placement), ['APPSTORE_SEARCH_RESULTS']);
	assert.deepEqual(ineligibleTargets([{}, null].filter(Boolean), [null]), []);
	assert.equal(ineligibleTargets([{ countriesOrRegions: ['XX'] }], [])[0].campaign, '');
});

test('the gate is skipped on request or without an app id, and a failed check only warns', async () => {
	const never = async () => assert.fail('not asked');
	assert.deepEqual(await eligibilityGate({ org: 1, adamId: 111, planned: [], skip: true, pull: never }), []);
	assert.deepEqual(await eligibilityGate({ org: 1, adamId: null, planned: [], pull: never }), []);
	const { result, out } = await capture(() => eligibilityGate({ org: 1, adamId: 111, planned: [], pull: async () => { throw new Error('HTTP 503'); } }));
	assert.deepEqual(result, []);
	assert.match(out, /could not check where app 111 may serve ads — HTTP 503/);
});

test('the gate passes a clean plan and refuses a blocked one with a table', async () => {
	const pull = async () => ROWS;
	assert.deepEqual(await eligibilityGate({ org: 1, adamId: 111, planned: [{ name: 'A', countriesOrRegions: ['US'] }], pull }), []);
	const { out } = await capture(() =>
		eligibilityGate({ org: 1, adamId: 111, planned: [{ name: 'A', countriesOrRegions: ['DE', 'XX'] }], pull }).then(
			() => assert.fail('should refuse'),
			(err) => assert.match(err.message, /will not serve this app/),
		));
	assert.match(out, /2 target\(s\) where app 111 cannot serve ads/);
	assert.match(out, /DE\s+APPSTORE_SEARCH_RESULTS\s+.*ineligible/);
	assert.match(out, /XX\s+APPSTORE_SEARCH_RESULTS\s+.*not offered/);
});

test('pullEligibility asks for the app by numeric id', async () => {
	const seen = [];
	const original = globalThis.fetch;
	globalThis.fetch = async (url, init) => {
		seen.push({ url: String(url), body: JSON.parse(init.body) });
		return new Response(JSON.stringify({ result: ROWS, pagination: { offset: 0, pageSize: ROWS.length } }), { status: 200 });
	};
	try {
		const rows = await pullEligibility(555, '111');
		assert.equal(rows.length, ROWS.length);
	} finally {
		globalThis.fetch = original;
	}
	assert.match(seen[0].url, /\/v1\/eligibilities\/apps\/query$/);
	assert.deepEqual(seen[0].body.filters, [{ field: 'adamId', operator: 'EQUALS', value: 111 }]);
});
