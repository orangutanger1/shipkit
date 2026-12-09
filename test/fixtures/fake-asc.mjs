#!/usr/bin/env node
// Fake `asc` binary for status-biz tests: behaviour is chosen by FAKE_ASC_MODE
// so one script serves every collectAds branch without touching the network.
import { liveAsc } from './live.mjs';

const mode = process.env.FAKE_ASC_MODE || 'no-auth';

// The real `asc ads auth status`, verbatim from the live capture, with the org
// id swapped for the one these tests assert on. Written out by hand it read
// `active: {org: '555'}` for years — a key asc has never emitted — so every
// test that "covered" the org lookup was agreeing with a fiction.
const authed = (orgId) => {
	const auth = liveAsc('ads-auth-status');
	auth.active.org_id = orgId;
	for (const c of auth.credentials) c.org_id = orgId;
	return auth;
};
const args = process.argv.slice(2);

// The reports themselves come over Apple Ads v1, stubbed on globalThis.fetch
// by the tests; asc only ever answers for the credentials and the token.
const bodies = {
	'no-auth': { credentials: [] },
	'no-org': { credentials: [{ name: 'x' }], active: {} },
	full: authed('555'),
	'zero-installs': authed('555'),
};

process.stdout.write(JSON.stringify(args.includes('token') ? { access_token: 'tok' } : (bodies[mode] ?? {})));
