// `ship release` — the chain, its gates, and what it does when one fails. The
// steps are the real command modules; the repo they run against is a temp one
// with a fake `asc`, so preflight answers honestly and the later steps refuse
// for the reasons they would really refuse for.
import assert from 'node:assert/strict';
import test from 'node:test';
import { calls, capture, fakeBins, fakeHome, inDir, json, repo, resetCalls, setBin, withFetch } from './fixtures/cmd.mjs';

await fakeHome();
await fakeBins(['asc', 'npx']);

const { run } = await import('../src/commands/release.mjs');
const { setDryRun } = await import('../src/exec.mjs');

const CONFIG = {
	name: 'Demo', bundleId: 'com.demo.app', version: '1.2.0',
	asc: { appId: '111', primaryLocale: 'en-US' },
	store: { locales: ['en-US'] },
	legal: { privacyUrl: null, supportUrl: null, euTrader: null },
};
const APP_JSON = { expo: { version: '1.2.0', ios: { bundleIdentifier: 'com.demo.app', infoPlist: { ITSAppUsesNonExemptEncryption: false } } } };

/** @param {string[]} args @param {{flags?: object, dir: string}} opts */
async function release(args, { flags = {}, dir }) {
	setBin('asc', []);
	const { result, out } = await capture(() =>
		inDir(dir, () => withFetch(async () => json({ items: [] }), () => run({ args, flags }))),
	);
	return { code: result, out };
}

const releaseRepo = (files = {}) => repo({ config: CONFIG, files: { 'app.json': APP_JSON, ...files }, prefix: 'ship-release-' });

test('release takes no arguments and only the four steps it has', async () => {
	const dir = await releaseRepo();
	await assert.rejects(() => release(['now'], { dir }), /unexpected argument "now"/);
	await assert.rejects(() => release([], { dir, flags: { from: 'ship-it' } }), /unknown step "ship-it"/);
});

test('every step can be skipped, and the summary says why each was', async () => {
	const dir = await releaseRepo();
	const { code, out } = await release([], { dir, flags: { from: 'build', 'skip-build': true, 'skip-submit': true } });
	assert.equal(code, 0);
	assert.match(out, /resuming at build — earlier steps assumed done/);
	assert.match(out, /before --from build/);
	assert.match(out, /--skip-build/);
	assert.match(out, /--skip-submit/);
	assert.match(out, /Demo 1.2.0 released/);
	assert.match(out, /ship status --version 1.2.0/);
});

test('a failing step stops the chain and names the resume command', async () => {
	const dir = await releaseRepo();
	await assert.rejects(
		() => release([], { dir, flags: { offline: true, 'skip-build': true, 'skip-submit': true } }),
		/release stopped: preflight exited 1/,
	);
});

test('--force keeps going past a failure and reports it in the summary', async () => {
	const dir = await releaseRepo();
	const { code, out } = await release([], { dir, flags: { offline: true, force: true, 'skip-build': true, 'skip-submit': true } });
	assert.equal(code, 1, 'the chain finished, but the release did not succeed');
	assert.match(out, /--force: a failing step will not stop the chain/);
	assert.match(out, /preflight failed \(exit 1\)|preflight threw/);
	assert.match(out, /release completed with failures/);
	assert.match(out, /ship release --from preflight/);
});

test('a step that throws is caught under --force, and the summary marks it failed', async () => {
	const dir = await releaseRepo();
	const { code, out } = await release([], { dir, flags: { from: 'build', force: true, 'skip-submit': true } });
	assert.equal(code, 1);
	assert.match(out, /(threw|failed \(exit)/);
	assert.match(out, /failed/);
});

test('--dry-run narrates the chain without mutating anything', async () => {
	const dir = await releaseRepo();
	setDryRun(true);
	try {
		const { code, out } = await release([], { dir, flags: { from: 'build', 'skip-build': true, 'skip-submit': true } });
		assert.equal(code, 0);
		assert.match(out, /dry run — every step narrates its mutations/);
		assert.match(out, /nothing was mutated/);
	} finally {
		setDryRun(false);
	}
});

test('a step that throws stops the chain when --force was not passed', async () => {
	const dir = await releaseRepo();
	// `build` throws rather than exiting: without --force the throw is re-raised
	// untouched, so the caller sees the step's own diagnosis, not a summary row.
	await assert.rejects(() => release([], { dir, flags: { from: 'build', 'skip-submit': true } }));
});

test('a step that succeeds is reported as ran, and the chain finishes clean', async () => {
	const dir = await releaseRepo({
		'store/staged/en-US.json': {
			locale: 'en-US', name: 'Glovebox', subtitle: 'Car maintenance log',
			keywords: 'oil change,service log,mileage,repair history,garage notes,fuel economy,car care',
			description: 'Glovebox keeps every service, repair and fill-up for your car in one place, so the next mechanic can see exactly what was done.',
			promotionalText: 'Now with reminders', whatsNew: 'Reminders for every service interval.',
			supportUrl: 'https://demo.example/support', privacyPolicyUrl: 'https://demo.example/privacy',
		},
	});
	setBin('asc', [
		['versions list', { out: { data: [{ id: 'v1', attributes: { versionString: '1.2.0', appStoreState: 'PREPARE_FOR_SUBMISSION' } }] } }],
		// meta apply asks whether a build exists before it pushes release notes.
		['builds list', { out: { data: [{ id: 'b1' }] } }],
		['metadata apply .*--dry-run', { out: { plan: { localizations: [{ action: 'update', locale: 'en-US' }] } } }],
		['metadata apply', { out: { applied: [{ locale: 'en-US', ok: true }] } }],
	]);
	const { result, out } = await capture(() =>
		inDir(dir, () => withFetch(async () => json({ items: [] }), () => run({ args: [], flags: { from: 'meta', 'skip-build': true, 'skip-submit': true } }))),
	);
	assert.equal(result, 0);
	assert.match(out, /\bran\b/);
	assert.doesNotMatch(out, /release completed with failures/);
});

test('a version App Store Connect does not have yet is created before preflight reads it', async () => {
	const dir = await releaseRepo();
	setBin('asc', [
		['versions list', { out: { data: [] } }],
		['versions create', { out: { data: { id: 'ver-new' } } }],
	]);
	await resetCalls();
	// preflight still fails here (no listings staged) — what matters is that the
	// version create ran first.
	const { out } = await capture(() =>
		inDir(dir, () => withFetch(async () => json({ items: [] }), () => run({ args: [], flags: { force: true, 'skip-build': true, 'skip-submit': true } }))),
	);
	assert.match(out, /created IOS version 1.2.0/);
	const asc = (await calls()).filter((call) => call.bin === 'asc').map((call) => call.args.slice(0, 2).join(' '));
	assert.equal(asc.indexOf('versions create'), 1, `create follows the first list: ${asc}`);
});

test('a refused version create stops the release, or warns under --force', async () => {
	const dir = await releaseRepo();
	await assert.rejects(() => release([], { dir, flags: { 'skip-build': true, 'skip-submit': true } }), /could not create IOS version 1.2.0/);
	const { out } = await release([], { dir, flags: { force: true, 'skip-build': true, 'skip-submit': true } });
	assert.match(out, /app store version: could not create IOS version 1.2.0.*continuing because --force/);
});

test('--offline and a build-only chain never consult App Store Connect for the version', async () => {
	const dir = await releaseRepo();
	const { out } = await release([], { dir, flags: { offline: true, force: true, 'skip-build': true, 'skip-submit': true } });
	assert.match(out, /skipped — --offline/);
	await resetCalls();
	await release([], { dir, flags: { from: 'build', 'skip-build': true, 'skip-submit': true } });
	assert.equal((await calls()).filter((call) => call.args[0] === 'versions').length, 0);
});
