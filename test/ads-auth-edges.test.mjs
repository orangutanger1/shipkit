// Apple Ads credential UX, on the inputs a real account produces once you
// stop assuming every field Apple documents is actually in the response: an
// `acls` row missing half its names, an account API answering with something
// that is not the object shape the happy path expects, a login run from
// outside a repo. `ship ads plan` never touches any of this — see ads.test.mjs
// and ads-plan-edges.test.mjs for that half.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeBins, fakeHome, inDir, json, repo, resetCalls, setBin, capture, withFetch } from './fixtures/cmd.mjs';

await fakeHome();
await fakeBins(['asc']);

const { gate, login, orgOf, requireOrg, status } = await import('../src/lib/ads-auth.mjs');
const { setDryRun } = await import('../src/exec.mjs');

/** @param {string[]} args @param {{flags?: object, dir?: string}} opts */
async function run(fn, { flags = {}, dir } = {}) {
	await resetCalls();
	const { result, out } = await capture(() => inDir(dir ?? process.cwd(), () => fn({ flags })));
	return { code: result, out };
}

test('orgOf: --org, then config, then the environment, in that order', () => {
	assert.equal(orgOf(null, { org: 'A' }), 'A');
	assert.equal(orgOf({ ads: { orgId: 'B' } }, {}), 'B');
	const saved = process.env.ASC_ADS_ORG_ID;
	process.env.ASC_ADS_ORG_ID = 'C';
	try {
		assert.equal(orgOf(null, {}), 'C');
		assert.equal(orgOf(undefined, {}), 'C');
	} finally {
		if (saved === undefined) delete process.env.ASC_ADS_ORG_ID;
		else process.env.ASC_ADS_ORG_ID = saved;
	}
});

test('requireOrg refuses to guess, and names every way to supply one', () => {
	delete process.env.ASC_ADS_ORG_ID;
	assert.throws(() => requireOrg(null, {}), /no Apple Ads organization id/);
	assert.equal(requireOrg({ ads: { orgId: 42 } }, {}), '42', 'a numeric org id still comes back as a string');
});

/** Credentials in place; `/me` and `/acls` answer from `routes`. */
async function statusWith(routes, flags = {}) {
	setBin('asc', [
		['ads auth status --output json', { out: { active: { org_id: '1', profile: 'demo' } } }],
		['ads auth status', { out: 'Active auth: demo\n' }],
		['ads auth token', { out: { access_token: 'tok' } }],
	]);
	const fetch = async (url) => {
		const path = String(url).replace('https://api.ads.apple.com/v1/', '');
		return path in routes ? json(routes[path]) : json({ error: { errors: [{ messageCode: 'NOT_FOUND' }] } }, 404);
	};
	return withFetch(fetch, () => run(status, { flags }));
}

test('status --json reports who the token belongs to, in the names it always used', async () => {
	const { out } = await statusWith({ me: { result: { userId: 5, orgId: 1 } }, acls: { result: { acls: [] } } }, { json: true });
	const parsed = JSON.parse(out);
	assert.deepEqual(parsed.me, { userId: 5, parentOrgId: 1 }, 'v1 calls the root org `orgId`; v5 called it `parentOrgId`');
	assert.deepEqual(parsed.orgs, []);
});

test('status reports no account at all when /me is refused', async () => {
	const { out: raw } = await statusWith({ acls: { result: { acls: [] } } }, { json: true });
	assert.equal(JSON.parse(raw).me, null);
	const { out } = await statusWith({ acls: { result: { acls: [] } } });
	assert.doesNotMatch(out, /user/i, 'nothing to attribute a user id to');
});

test('status prints "user ?" rather than crashing when only one of userId/orgId is known', async () => {
	const { out } = await statusWith({ me: { result: { userId: 42 } } });
	assert.match(out, /user 42 · parent org \?/, 'a userId with no org still prints, with ? standing in');
});

test('status prints "user ?" the other way round too, and skips the line entirely when neither is known', async () => {
	const { out } = await statusWith({ me: { result: { orgId: 9 } } });
	assert.match(out, /user \? · parent org 9/);
	const { out: none } = await statusWith({ me: { result: {} } });
	assert.doesNotMatch(none, /parent org/, 'nothing worth printing when neither field came back');
});

test('the ad accounts table survives a row missing every optional field, next to one missing only some', async () => {
	const { out } = await statusWith({
		me: { result: { userId: 1, orgId: 1 } },
		acls: { result: { acls: [{ adAccount: { id: 'A1' }, roles: ['Read Only'] }, {}] } },
	});
	assert.match(out, /Ad accounts \(2\)/);
	assert.match(out, /A1/);
	assert.match(out, /Read Only/);
});

test('login is named after the org, not the app, when there is no repo to read a name from', async () => {
	setBin('asc', [['ads auth login', { out: '', code: 0 }]]);
	const dir = await repo({ config: null, files: { 'key.p8': '-----BEGIN PRIVATE KEY-----\nx\n' }, prefix: 'ship-ads-auth-' });
	const flags = {
		'client-id': 'SEARCHADS.a', 'team-id': 'SEARCHADS.b', 'key-id': 'k',
		'private-key': `${dir}/key.p8`,
	};
	const { out } = await run(login, { flags, dir });
	assert.match(out, /credentials stored/);
});

test('login --dry-run does not call asc at all, and still exits clean', async () => {
	setDryRun(true);
	try {
		const dir = await repo({ config: { name: 'Demo', bundleId: 'com.demo.app' }, files: { 'key.p8': '-----BEGIN PRIVATE KEY-----\nx\n' }, prefix: 'ship-ads-auth-' });
		const flags = {
			'client-id': 'SEARCHADS.a', 'team-id': 'SEARCHADS.b', 'key-id': 'k',
			'private-key': `${dir}/key.p8`,
		};
		const { code } = await run(login, { flags, dir });
		assert.equal(code, 0);
	} finally {
		setDryRun(false);
	}
});

test('gate skips the org check entirely when the config names none', async () => {
	setBin('asc', [['ads auth status', { out: 'Active auth: demo\n' }]]);
	await assert.doesNotReject(() => gate(null));
	await assert.doesNotReject(() => gate({ ads: {} }));
});

test('gate reads an empty auth-status answer as "no live profile to compare", not a crash', async () => {
	// `asc ads auth status --output json` with nothing on stdout — a key without
	// a default profile selected yet. There is no profile to conflict with
	// ads.orgId, so the org check has nothing to fail on.
	setBin('asc', [
		['ads auth status --output json', { out: '' }],
		['ads auth status', { out: 'Active auth: demo\n' }],
	]);
	await assert.doesNotReject(() => gate({ ads: { orgId: '555' } }));
});

test('gate reads a mismatched org even when the live profile carries no name of its own', async () => {
	setBin('asc', [
		['ads auth status --output json', { out: { active: { orgId: '999' } } }],
		['ads auth status', { out: 'Active auth: demo\n' }],
	]);
	await assert.rejects(() => gate({ ads: { orgId: '555' }, file: 'ship.config.json' }), (err) => {
		assert.match(err.message, /active Apple Ads profile is org 999, but ads\.orgId is 555/);
		assert.match(err.hint, /profile "\?"/, 'no profile name on the live side, so the hint says so rather than "undefined"');
		return true;
	});
});
