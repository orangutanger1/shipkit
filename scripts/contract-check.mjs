#!/usr/bin/env node
// Asks the real services whether the shapes this codebase reads still exist.
//
// Deliberately NOT part of `npm run check`: it needs credentials and the
// network, and a red run here is not a broken commit — it is Apple or
// RevenueCat having changed something under us. Run it on a schedule, and read
// a failure as news rather than as a regression.
//
//   node scripts/contract-check.mjs [--app 3981227441] [--version 1.0]
//                                    [--analytics-app 5633347334]
//
// `--app` (or SHIP_CONTRACT_APP) has to be the app the fixtures were captured
// from, because the field diff cannot tell "Apple stopped sending this" from
// "this app has no keywords to report a byte count for". The committed fixtures
// carry a placeholder id, so the real one is supplied here and never stored.
// The analytics half takes its own app: it needs one that actually has a report
// request, and the fixture app has none.
//
// What it checks, in the order the damage is quietest:
//
//  1. Every field the committed fixtures carry is still present live. A field
//     that disappears is the failure mode that has bitten this codebase every
//     time: `active.org` for an org id asc calls `org_id`, findings under
//     `checks` that the reader looked for elsewhere. None of them crashed —
//     they read as zero, which looks exactly like a quiet account.
//  2. The six analytics report names in src/lib/analytics-api.mjs still exist.
//     They are hardcoded English strings matched exactly, so a rename empties
//     the funnel silently rather than failing.
//
// It compares field *paths*, never values: a real account's numbers change
// every day and none of this code cares what they are.
import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { promisify } from 'node:util';
import { REPORTS } from '../src/lib/analytics-api.mjs';

const run = promisify(execFile);
/** @param {string} name @param {string} fallback @returns {string} */
const flag = (name, fallback) => {
	const i = process.argv.indexOf(`--${name}`);
	return i === -1 ? fallback : process.argv[i + 1];
};
// The fixtures carry a placeholder app id — they are committed to a public repo,
// so the real one lives in the operator's environment, never here.
const APP = flag('app', process.env.SHIP_CONTRACT_APP ?? '');
const ANALYTICS_APP = flag('analytics-app', APP);
const VERSION = flag('version', '1.0');
if (!APP)
	throw new Error(
		'no app id: pass --app <id> or set SHIP_CONTRACT_APP. It has to be the app the fixtures were captured from — a field missing from another app\'s data is not a contract change, and this check cannot tell the difference.',
	);
const FIXTURES = new URL('../test/fixtures/live/asc/', import.meta.url);
const INDEX = new URL('../test/fixtures/live/index.json', import.meta.url);

/** Fixtures that are a deliberate snapshot of a state the app is no longer in. */
const HISTORICAL = /-unanswered|-35-blockers|-rejected|-empty|^analytics-view|^screenshots-list/;

/** @returns {string} `a.b` for a nested key, and the bare key at the root. */
const path = (/** @type {string} */ p, /** @type {string} */ k) => (p ? `${p}.${k}` : k);

/**
 * Every field path in a payload, with array indices collapsed to `[]` so that
 * "the list is shorter today" is not read as "the contract changed".
 * @param {unknown} node
 * @param {string} [prefix]
 * @param {Set<string>} [into]
 * @returns {Set<string>}
 */
function paths(node, prefix = '', into = new Set()) {
	if (Array.isArray(node)) {
		for (const item of node) paths(item, `${prefix}[]`, into);
		return into;
	}
	if (!node || typeof node !== 'object') return into;
	for (const [k, v] of Object.entries(node)) {
		const p = path(prefix, k);
		into.add(p);
		paths(v, p, into);
	}
	return into;
}

/** @param {string[]} args @returns {Promise<{payload: unknown, error: string|null}>} */
async function ascJSON(args) {
	try {
		const { stdout } = await run('asc', [...args, '--output', 'json'], { maxBuffer: 64 * 1024 * 1024 });
		return { payload: JSON.parse(stdout.trim() || 'null'), error: null };
	} catch (e) {
		const err = /** @type {{stdout?: string, stderr?: string}} */ (e);
		try {
			// `asc validate` exits non-zero because it found blockers; the payload is still good.
			return { payload: JSON.parse((err.stdout ?? '').trim() || 'null'), error: null };
		} catch {
			return { payload: null, error: (err.stderr ?? String(e)).trim().split('\n')[0] ?? 'failed' };
		}
	}
}

const index = JSON.parse(await readFile(INDEX, 'utf8'));
/** @type {Record<string, string>} */
const commands = index.asc.files;

// The fixtures name a placeholder bundle id too, and `apps list --bundle-id`
// filters on it — pointed at the placeholder it matches nothing, and every field
// reads as missing. Ask the app itself rather than making the operator pass it.
const identity = await ascJSON(['apps', 'view', '--id', APP]);
const realBundle = /** @type {any} */ (identity.payload)?.data?.attributes?.bundleId;
if (!realBundle) throw new Error(`could not read app ${APP}: ${identity.error ?? 'no bundle id in the response'}`);

/** @type {string[]} */
const failures = [];
/** @type {string[]} */
const notes = [];

for (const file of (await readdir(FIXTURES)).filter((f) => f.endsWith('.json')).sort()) {
	const slug = file.replace(/\.json$/, '');
	if (HISTORICAL.test(slug)) continue;
	const command = commands[file];
	if (!command || !command.startsWith('asc ')) {
		notes.push(`${slug}: no command recorded in index.json — cannot re-check`);
		continue;
	}
	const args = command.replace(/^asc /, '').replace(/ --output json.*$/, '').split(' ')
		.map((a) => (a === index.app.appId ? APP : a === index.app.bundleId ? realBundle : a === '1.0' ? VERSION : a));
	const { payload, error } = await ascJSON(args);
	if (error) {
		failures.push(`${slug}: ${error}`);
		continue;
	}
	const before = paths(JSON.parse(await readFile(new URL(file, FIXTURES), 'utf8')));
	const after = paths(payload);
	const gone = [...before].filter((p) => !after.has(p));
	// A field that appeared is worth knowing about and is never a failure.
	const added = [...after].filter((p) => !before.has(p));
	if (gone.length) failures.push(`${slug}: no longer answers ${gone.join(', ')}`);
	if (added.length) notes.push(`${slug}: now also answers ${added.join(', ')}`);
	console.log(`${gone.length ? '✗' : '✓'} ${slug}`);
}

// The report names are matched as exact English strings, so a rename does not
// throw — it just stops matching, and every funnel number becomes zero.
/** @type {string[]} */
const renamed = [];
const requests = await ascJSON(['analytics', 'requests', '--app', ANALYTICS_APP, '--paginate']);
const rows = Array.isArray(/** @type {any} */ (requests.payload)?.data) ? /** @type {any} */ (requests.payload).data : [];
if (!rows.length) {
	notes.push(
		`analytics: app ${ANALYTICS_APP} has no report requests, so the ${Object.keys(REPORTS).length} report names in REPORTS are still unverified — point --analytics-app at an app that has one`,
	);
} else {
	const requestId = rows[0]?.id;
	const view = await ascJSON(['analytics', 'view', '--request-id', String(requestId), '--paginate']);
	const live = new Set(
		(Array.isArray(/** @type {any} */ (view.payload)?.data) ? /** @type {any} */ (view.payload).data : [])
			.map((/** @type {{name?: string}} */ r) => r?.name)
			.filter(Boolean),
	);
	for (const [key, name] of Object.entries(REPORTS))
		if (!live.has(name)) renamed.push(`analytics: REPORTS.${key} is "${name}", which Apple no longer lists`);
	failures.push(...renamed);
	console.log(`${renamed.length ? '✗' : '✓'} analytics report names — ${Object.keys(REPORTS).length} of ${live.size} listed reports matched`);
}

for (const n of notes) console.log(`· ${n}`);
if (failures.length) {
	console.error(`\n${failures.length} contract change${failures.length === 1 ? '' : 's'}:`);
	for (const f of failures) console.error(`  ✗ ${f}`);
	console.error('\nRe-capture with scripts/recapture-live.mjs and read the diff before changing any reader.');
	process.exit(1);
}
console.log('\ncontract unchanged');
