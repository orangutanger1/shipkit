#!/usr/bin/env node
// Refreshes test/fixtures/live/asc/ from the real App Store Connect API.
//
// Not part of `npm run check` — it needs credentials and the network, and it
// writes into the repo. Run it by hand, then read the diff: a changed payload
// is Apple changing the contract under us, which is the one thing a stubbed
// suite can never tell you.
//
//   node scripts/recapture-live.mjs [--app 3981227441] [--version 1.0]
//
// The app has to be one whose whole state is disposable — these payloads land
// in git. Shipkit Smoke 01 is that app: it exists to be the empty-state fixture.
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { redactPayload } from './lib/redact.mjs';

const run = promisify(execFile);
/** @param {string} name @param {string} fallback @returns {string} */
const flag = (name, fallback) => {
	const i = process.argv.indexOf(`--${name}`);
	return i === -1 ? fallback : process.argv[i + 1];
};
const APP = flag('app', '3981227441');
const VERSION = flag('version', '1.0');
const BUNDLE = flag('bundle-id', 'com.example.smoke');
const OUT = new URL('../test/fixtures/live/asc/', import.meta.url);

/** Read-only commands only. Nothing here may write to App Store Connect. */
const COMMANDS = {
	'auth-status': ['auth', 'status'],
	'ads-auth-status': ['ads', 'auth', 'status'],
	'ads-acls': ['ads', 'acls'],
	'ads-me': ['ads', 'me'],
	'apps-list': ['apps', 'list', '--bundle-id', BUNDLE, '--limit', '200'],
	'apps-view': ['apps', 'view', '--id', APP],
	'app-tags-list': ['app-tags', 'list', '--app', APP],
	'age-rating-view': ['age-rating', 'view', '--app', APP],
	'apps-content-rights-view': ['apps', 'content-rights', 'view', '--app', APP],
	'versions-list': ['versions', 'list', '--app', APP, '--platform', 'IOS', '--limit', '50'],
	'builds-list': ['builds', 'list', '--app', APP, '--limit', '5'],
	validate: ['validate', '--app', APP, '--version', VERSION, '--platform', 'IOS'],
	status: ['status', '--app', APP, '--platform', 'IOS', '--include', 'app,builds,appstore,review'],
	'subscriptions-list': ['subscriptions', 'list', '--app', APP, '--paginate'],
	'pricing-schedule-view': ['pricing', 'schedule', 'view', '--app', APP],
	'product-pages-custom-pages-list': ['product-pages', 'custom-pages', 'list', '--app', APP, '--paginate'],
	'testflight-groups-list': ['testflight', 'groups', 'list', '--app', APP],
	'testflight-testers-list': ['testflight', 'testers', 'list', '--app', APP],
	'web-auth-status': ['web', 'auth', 'status'],
	'analytics-requests': ['analytics', 'requests', '--app', APP, '--paginate'],
	'metadata-keywords-audit': ['metadata', 'keywords', 'audit', '--app', APP, '--version', VERSION],
};

/** Credential identifiers are not contract shape, and these files are committed.
 *
 * The account's own identifiers — app ids, the Apple Ads org, RevenueCat object
 * ids, other apps' names — go through scripts/lib/redact.mjs on top of this, so
 * a re-capture cannot put the real ones back into a public repository.
 * @param {string} slug @param {any} payload @returns {any} */
const redact = (slug, payload) => {
	if (slug === 'auth-status') {
		payload.storageLocation = '/home/tester/.asc/config.json';
		for (const c of payload.credentials ?? []) {
			c.keyId = 'REDACTED_KEY_ID';
			c.storedIn = 'config: /home/tester/.asc/config.json';
		}
	}
	if (slug === 'ads-auth-status')
		for (const c of payload.credentials ?? [])
			for (const k of ['client_id', 'team_id', 'key_id']) if (k in c) c[k] = `REDACTED_${k.toUpperCase()}`;
	return redactPayload(payload);
};

await mkdir(OUT, { recursive: true });
let failures = 0;
for (const [slug, args] of Object.entries(COMMANDS)) {
	const argv = [...args, '--output', 'json'];
	let stdout = '';
	let stderr = '';
	let code = 0;
	try {
		({ stdout, stderr } = await run('asc', argv, { maxBuffer: 64 * 1024 * 1024 }));
	} catch (e) {
		// `asc validate` exits non-zero *because* it found blockers, and prints the
		// payload anyway — a non-zero exit is only a failure if no JSON came with it.
		({ stdout = '', stderr = '' } = /** @type {{stdout?: string, stderr?: string}} */ (e));
		code = 1;
	}
	let payload = null;
	try {
		payload = JSON.parse(stdout.trim() || 'null');
	} catch {
		payload = null;
	}
	if (payload === null) {
		failures += 1;
		console.error(`✗ ${slug}: no JSON (exit ${code}) ${stderr.trim().split('\n')[0] ?? ''}`);
		continue;
	}
	await writeFile(new URL(`${slug}.json`, OUT), `${JSON.stringify(redact(slug, payload), null, '\t')}\n`);
	console.log(`✓ ${slug}${code ? ` (exit ${code}, payload kept)` : ''}`);
}
console.log(`\nUpdate the capturedAt date in test/fixtures/live/index.json, then read \`git diff\`.`);
process.exit(failures ? 1 : 0);
