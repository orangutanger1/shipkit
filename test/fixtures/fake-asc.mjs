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
const isReport = args.includes('reports');

const bodies = {
	'no-auth': { credentials: [] },
	'no-org': { credentials: [{ name: 'x' }], active: {} },
	full: isReport
		? {
				reportingDataResponse: {
					row: [
						{ total: { localSpend: { amount: 12.5 }, totalInstalls: 3, taps: 10, impressions: 100 } },
						{ granularity: [{ localSpend: 2.5, totalInstalls: 1, taps: 4, impressions: 40 }] },
					],
				},
			}
		: authed('555'),
	'zero-installs': isReport
		? { reportingDataResponse: { row: [{ total: { localSpend: { amount: 5 }, totalInstalls: 0, taps: 1, impressions: 10 } }] } }
		: authed('555'),
};

process.stdout.write(JSON.stringify(bodies[mode] ?? {}));
