// `ship ota` end to end: the native-graph gate, the environment gate, and the
// two halves of the publish. The outer half re-execs itself under `eas
// env:exec`; the inner half is invoked directly here with --inner, which is
// exactly what that re-exec does. `eas`, `npx` and the update server are all
// stubbed.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { calls, capture, fakeBins, fakeHome, inDir, repo, resetCalls, setBin, withFetch, writeFiles } from './fixtures/cmd.mjs';

await fakeHome();
await fakeBins(['npx', 'eas']);

const { run } = await import('../src/commands/ota.mjs');
const { setDryRun } = await import('../src/exec.mjs');
const { nativeConfigFingerprint, nativeFingerprint } = await import('../src/lib/native.mjs');

const CONFIG = { name: 'Demo', bundleId: 'com.demo.app', version: '1.2.0', eas: { channel: 'production', environment: 'production' }, ota: { requiredEnv: ['EXPO_PUBLIC_RC_IOS_KEY'] } };
const APP_JSON = { expo: { name: 'Demo', version: '1.2.0', platforms: ['ios'], updates: { url: 'https://u.expo.dev/proj-1' }, ios: { bundleIdentifier: 'com.demo.app' } } };
const PKG = { name: 'demo', dependencies: { 'expo-updates': '~0.25.0', react: '19.0.0' } };

/**
 * The lock `ship build` would have written for this tree — fingerprinted from
 * the tree itself, so "unchanged" means what the command means by it.
 * @param {object} [over] what a test wants to differ from the built binary
 */
async function lock(dir, over = {}) {
	return {
		version: '1.2.0', builtAt: '2026-08-01T00:00:00.000Z',
		deps: await nativeFingerprint(dir), config: await nativeConfigFingerprint(dir),
		...over,
	};
}

/** @param {Record<string, unknown>} [files] @param {object} [config] */
async function otaRepo(files = {}, config = {}) {
	const dir = await repo({ config: { ...CONFIG, ...config }, files: { 'app.json': APP_JSON, 'package.json': PKG, ...files }, prefix: 'ship-ota-' });
	if (!('.asc/native-lock.json' in files)) await writeFiles(dir, { '.asc/native-lock.json': await lock(dir) });
	return dir;
}

/** No update server: every outer run asks what the branch serves, and a test must never reach the network. */
const offline = async () => {
	throw new Error('offline');
};

/** @param {{flags?: object, dir: string, args?: string[], fetch?: typeof globalThis.fetch}} opts */
async function ota({ flags = {}, dir, args = [], fetch = offline }) {
	await resetCalls();
	const call = () => inDir(dir, () => run({ args, flags }));
	const { result, out } = await capture(() => withFetch(fetch, call));
	return { code: result, out };
}

test('ota takes no arguments', async () => {
	const dir = await otaRepo();
	await assert.rejects(() => ota({ dir, args: ['publish'] }), /unexpected argument "publish"/);
});

test('--check on an unchanged tree reports OTA SAFE and publishes nothing', async () => {
	const dir = await otaRepo();
	const { code, out } = await ota({ dir, flags: { check: true } });
	assert.equal(code, 0);
	assert.match(out, /OTA SAFE/);
	assert.match(out, /baseline: 1.2.0 built/);
	assert.equal((await calls()).length, 0);
});

test('a changed native dependency makes the tree unsafe, and --check exits 1', async () => {
	const dir = await otaRepo({ '.asc/native-lock.json': { version: '1.2.0', builtAt: '2026-08-01T00:00:00.000Z', deps: { 'expo-updates': '~0.24.0', 'react-native-purchases': '^8.0.0' }, config: {} } });
	const { code, out } = await ota({ dir, flags: { check: true } });
	assert.equal(code, 1);
	assert.match(out, /OTA UNSAFE/);
	assert.match(out, /expo-updates/);
	assert.match(out, /react-native-purchases/);
	assert.match(out, /run `ship build`/);
});

test('no recorded build at all is unsafe, and publishing is refused', async () => {
	const dir = await otaRepo({ '.asc/native-lock.json': null });
	const { code } = await ota({ dir, flags: { check: true } });
	assert.equal(code, 1);
	await assert.rejects(() => ota({ dir, flags: { message: 'fix' } }), /native graph drifted since the last build/);
});

test('a version bump invalidates the baseline, because runtimeVersion moved', async () => {
	const dir = await otaRepo({ '.asc/native-lock.json': { version: '1.1.0', builtAt: '2026-08-01T00:00:00.000Z', deps: {}, config: {} } });
	const { out } = await ota({ dir, flags: { check: true } });
	assert.match(out, /app version moved 1.1.0 → 1.2.0/);
});

test('a changed native config key is drift too', async () => {
	const dir = await otaRepo({ '.asc/native-lock.json': { version: '1.2.0', builtAt: '2026-08-01T00:00:00.000Z', deps: { 'expo-updates': '~0.25.0' }, config: { platforms: ['ios', 'android'] } } });
	const { out } = await ota({ dir, flags: { check: true } });
	assert.match(out, /OTA UNSAFE/);
});

test('publishing needs a message, and --force is the only way past drift', async () => {
	const dir = await otaRepo();
	await assert.rejects(() => ota({ dir, flags: {} }), /--message is required/);

	const drifted = await otaRepo({ '.asc/native-lock.json': { version: '1.2.0', builtAt: '2026-08-01T00:00:00.000Z', deps: {}, config: {} } });
	const { out } = await ota({ dir: drifted, flags: { force: true, message: 'fix paywall copy' } });
	assert.match(out, /publishing an OTA over a CHANGED NATIVE GRAPH/);
});

test('the outer half re-execs itself inside the EAS environment', async () => {
	setBin('npx', [['env:exec', { out: '' }]]);
	const dir = await otaRepo();
	const { code } = await ota({ dir, flags: { message: 'fix paywall copy', environment: 'staging', branch: 'beta' } });
	assert.equal(code, 0);
	const call = (await calls()).find((c) => c.args.includes('env:exec'));
	assert.equal(call.args[call.args.indexOf('env:exec') + 1], 'staging');
	assert.match(call.args.join(' '), /ota --inner --branch beta/);
	assert.match(call.args.join(' '), /--message-b64 [A-Za-z0-9+/=]+/, 'the message crosses the shell as base64');
});

test('a failing publish names the environment it failed in', async () => {
	setBin('npx', [['env:exec', { out: '', code: 2 }]]);
	const dir = await otaRepo();
	await assert.rejects(() => ota({ dir, flags: { message: 'fix' } }), /failed inside the production environment \(exit 2\)/);
});

test('--dry-run publishes nothing and leaves the baseline alone', async () => {
	const dir = await otaRepo();
	setDryRun(true);
	try {
		const { code, out } = await ota({ dir, flags: { message: 'fix' } });
		assert.equal(code, 0);
		assert.match(out, /dry run — no update published/);
	} finally {
		setDryRun(false);
	}
});

// ── the inner half, as `eas env:exec` invokes it ─────────────────────────────

const BUNDLE = (key) => `var x=1;/*${key}*/`;

/** expo export writes one bundle; eas update answers with the published entry. */
function innerBins({ key = 'rc-key-value', platform = 'ios', updateId = 'upd-1', updateCode = 0 } = {}) {
	setBin('npx', [
		['expo export', { out: '', files: { [`dist/_expo/static/js/${platform}/index-abc.hbc`]: BUNDLE(key) } }],
		['eas-cli@latest update', { out: JSON.stringify([{ id: updateId, platform }]), code: updateCode }],
	]);
}

const served = (id) => async () => new Response(`{"id":"${id}"}`);

test('the inner half verifies the secret reached the bundle, publishes, and checks what is served', async () => {
	innerBins();
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	const dir = await otaRepo();
	const { code, out } = await ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix paywall copy').toString('base64'), platforms: 'ios' }, fetch: served('upd-1') });
	assert.equal(code, 0);
	assert.match(out, /ios: index-abc.hbc verified \(md5 [0-9a-f]{32}\)/);
	assert.match(out, /production serves update upd-1/);
});

test('the inner half refuses to publish a bundle the secret did not reach', async () => {
	innerBins({ key: 'something-else' });
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	const dir = await otaRepo();
	await assert.rejects(
		() => ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') } }),
		/did not reach the ios bundle — this is the crash, refusing to publish/,
	);
});

test('the inner half refuses when the environment does not define the key at all', async () => {
	innerBins();
	delete process.env.EXPO_PUBLIC_RC_IOS_KEY;
	const dir = await otaRepo();
	await assert.rejects(
		() => ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') } }),
		/absent from the production environment/,
	);
});

test('the inner half needs a message of its own', async () => {
	const dir = await otaRepo();
	await assert.rejects(() => ota({ dir, flags: { inner: true } }), /ota inner: no message to publish/);
});

test('an export that produced no bundle, or several, is a refusal', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	setBin('npx', [['expo export', { out: '' }]]);
	const dir = await otaRepo();
	await assert.rejects(
		() => ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') } }),
		/expo export produced nothing to verify/,
	);

	setBin('npx', [['expo export', { out: '', files: { 'dist/_expo/static/js/ios/a.hbc': 'x', 'dist/_expo/static/js/ios/b.hbc': 'y' } }]]);
	await assert.rejects(
		() => ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') } }),
		/expected exactly one ios bundle .*found 2/,
	);
});

test('a failing eas update, and a branch serving something else, are both reported', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	innerBins({ updateCode: 1 });
	const dir = await otaRepo();
	await assert.rejects(() => ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') } }), /eas update failed \(exit 1\)/);

	innerBins();
	await assert.rejects(
		() => ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') }, fetch: served('upd-other') }),
		/serves upd-other for ios, not the upd-1 just published/,
	);
});

test('an update server that answers badly is reported as such', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	innerBins();
	const dir = await otaRepo();
	const flags = { inner: true, 'message-b64': Buffer.from('fix').toString('base64') };
	await assert.rejects(() => ota({ dir, flags, fetch: async () => new Response('nope', { status: 500 }) }), /answered 500 for the ios manifest/);
	await assert.rejects(() => ota({ dir, flags, fetch: async () => new Response('no manifest here') }), /answered with no manifest at all/);
	await assert.rejects(() => ota({ dir, flags, fetch: async () => new Response('{not json') }), /something that is not a manifest/);
});

test('without expo.updates.url the inner half says it cannot verify what is served', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	innerBins();
	const dir = await otaRepo({ 'app.json': { expo: { ...APP_JSON.expo, updates: undefined } } });
	const { code, out } = await ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') } });
	assert.equal(code, 0);
	assert.match(out, /cannot verify what production serves/);
});

test('a corrupted lock file with no readable version for a dependency still renders the drift table', async () => {
	// native-lock.json is untrusted JSON off disk — a stale schema or a
	// hand-edit can leave a dep entry with no string version at all. The table
	// has to say "unknown" rather than throw building the row.
	const dir = await otaRepo({ '.asc/native-lock.json': { version: '1.2.0', builtAt: '2026-08-01T00:00:00.000Z', deps: { 'expo-updates': null, 'react-native-purchases': null }, config: {} } });
	const { out } = await ota({ dir, flags: { check: true } });
	assert.match(out, /OTA UNSAFE/);
	assert.match(out, /react-native-purchases/, 'removed: lock had no readable version for it');
	assert.match(out, /expo-updates/, 'changed: the lock side of the arrow is unknown');
	assert.match(out, /\? →/);
});

test('a protocol-1 multipart manifest response is read up to its boundary', async () => {
	innerBins();
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	const dir = await otaRepo();
	const multipart = async () => new Response('{"id":"upd-1"}\n---boundary\nContent-Type: text/plain\n\nignored\n');
	const { code, out } = await ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') }, fetch: multipart });
	assert.equal(code, 0);
	assert.match(out, /production serves update upd-1/);
});

test('a bundle exported as plain .js, not Hermes bytecode, is still found and verified', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	setBin('npx', [
		['expo export', { out: '', files: { 'dist/_expo/static/js/ios/index-abc.js': BUNDLE('rc-key-value') } }],
		['eas-cli@latest update', { out: JSON.stringify([{ id: 'upd-1', platform: 'ios' }]) }],
	]);
	const dir = await otaRepo();
	const { code, out } = await ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') }, fetch: served('upd-1') });
	assert.equal(code, 0);
	assert.match(out, /index-abc\.js verified/);
});

test('an optional EXPO_PUBLIC_ value that did not inline is a note, not a refusal', async () => {
	innerBins();
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	process.env.EXPO_PUBLIC_OPTIONAL = 'never-lands-in-the-bundle';
	const dir = await otaRepo();
	try {
		const { code, out } = await ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') }, fetch: served('upd-1') });
		assert.equal(code, 0);
		assert.match(out, /EXPO_PUBLIC_OPTIONAL defined but not inlined — fine if they are optional/);
	} finally {
		delete process.env.EXPO_PUBLIC_OPTIONAL;
	}
});

test('eas update publishing with no id at all for any platform is refused, not silently accepted', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	setBin('npx', [
		['expo export', { out: '', files: { 'dist/_expo/static/js/ios/index-abc.hbc': BUNDLE('rc-key-value') } }],
		['eas-cli@latest update', { out: JSON.stringify([{ platform: 'android' }]) }],
	]);
	const dir = await otaRepo();
	await assert.rejects(
		() => ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') } }),
		/eas update published nothing identifiable for ios/,
	);
});

test('eas update publishing one entry for a different platform than requested is still checked, by falling back to it', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	setBin('npx', [
		['expo export', { out: '', files: { 'dist/_expo/static/js/ios/index-abc.hbc': BUNDLE('rc-key-value') } }],
		['eas-cli@latest update', { out: JSON.stringify([{ id: 'upd-x', platform: 'android' }]) }],
	]);
	const dir = await otaRepo();
	const { code, out } = await ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') }, fetch: served('upd-x') });
	assert.equal(code, 0);
	assert.match(out, /ios: production serves update upd-x/);
});

test('a served manifest with no id of its own is named "no update", not undefined', async () => {
	innerBins();
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	const dir = await otaRepo();
	await assert.rejects(
		() =>
			ota({
				dir,
				flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') },
				fetch: async () => new Response('{"note":"nothing recognisable"}'),
			}),
		/production serves no update for ios, not the upd-1 just published/,
	);
});

test('an environment nulled out of the config defaults to production, in both halves', async () => {
	// eas.environment is DEFAULTS-backed like everything else in ship.config.json,
	// so it is always 'production' unless the operator writes `"environment":
	// null` — deepMerge honours that the way it honours any other null override.
	const dir = await otaRepo({}, { eas: { channel: 'production', environment: null } });
	const { out } = await ota({ dir, flags: { check: true } });
	assert.match(out, /environment production/);

	innerBins();
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	const { out: innerOut } = await ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') }, fetch: served('upd-1') });
	assert.match(innerOut, /production serves update upd-1/);
});

test('an eas update call that answers with no parseable JSON at all is "nothing identifiable", not a crash', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	setBin('npx', [
		['expo export', { out: '', files: { 'dist/_expo/static/js/ios/index-abc.hbc': BUNDLE('rc-key-value') } }],
		['eas-cli@latest update', { out: '' }],
	]);
	const dir = await otaRepo();
	await assert.rejects(
		() => ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') } }),
		/eas update published nothing identifiable for ios/,
	);
});

test('--platforms all exports and verifies every platform, not just ios', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	setBin('npx', [
		['expo export --platform ios', { out: '', files: { 'dist/_expo/static/js/ios/index-abc.hbc': BUNDLE('rc-key-value') } }],
		['expo export --platform android', { out: '', files: { 'dist/_expo/static/js/android/index-abc.hbc': BUNDLE('rc-key-value') } }],
		['eas-cli@latest update', { out: JSON.stringify([{ id: 'upd-1', platform: 'ios' }, { id: 'upd-2', platform: 'android' }]) }],
	]);
	const byPlatform = async (_url, opts) => new Response(`{"id":"${opts.headers['expo-platform'] === 'android' ? 'upd-2' : 'upd-1'}"}`);
	const dir = await otaRepo();
	const { code, out } = await ota({ dir, flags: { inner: true, platforms: 'all', 'message-b64': Buffer.from('fix').toString('base64') }, fetch: byPlatform });
	assert.equal(code, 0);
	assert.match(out, /ios: production serves update upd-1/);
	assert.match(out, /android: production serves update upd-2/);
});

test('eas update answering with a single object, not an array, still publishes and verifies', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	setBin('npx', [
		['expo export', { out: '', files: { 'dist/_expo/static/js/ios/index-abc.hbc': BUNDLE('rc-key-value') } }],
		['eas-cli@latest update', { out: JSON.stringify({ id: 'upd-1', platform: 'ios' }) }],
	]);
	const dir = await otaRepo();
	const { code, out } = await ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') }, fetch: served('upd-1') });
	assert.equal(code, 0);
	assert.match(out, /production serves update upd-1/);
});

test('ota.requiredEnv nulled out of the config requires nothing, rather than crashing on a missing default', async () => {
	// DEFAULTS deep-merges `ota: { requiredEnv: [] }` into every config, so this
	// key is normally always present — the one way around that default is the
	// operator explicitly writing `"ota": null`, which deepMerge honours.
	innerBins();
	delete process.env.EXPO_PUBLIC_RC_IOS_KEY;
	const dir = await otaRepo({}, { ota: null });
	const { code } = await ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') }, fetch: served('upd-1') });
	assert.equal(code, 0, 'no requiredEnv key is missing, so publishing is not refused');
});

test('an app.json with no expo.platforms at all publishes to "all", not nothing', async () => {
	setBin('npx', [['env:exec', { out: '' }]]);
	const dir = await otaRepo({ 'app.json': { expo: { name: 'Demo', version: '1.2.0', ios: { bundleIdentifier: 'com.demo.app' } } } });
	const { code } = await ota({ dir, flags: { message: 'fix' } });
	assert.equal(code, 0);
	const call = (await calls()).find((c) => c.args.includes('env:exec'));
	assert.match(call.args.join(' '), /--platforms all/);
});

test('an environment with no EXPO_PUBLIC_ values at all is a warning, not a crash', async () => {
	const saved = Object.keys(process.env).filter((k) => k.startsWith('EXPO_PUBLIC_'));
	const values = saved.map((k) => [k, process.env[k]]);
	for (const k of saved) delete process.env[k];
	try {
		innerBins();
		const dir = await otaRepo({}, { ota: { requiredEnv: [] } });
		const { out } = await ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') }, fetch: served('upd-1') });
		assert.match(out, /defines no EXPO_PUBLIC_\* values/);
	} finally {
		for (const [k, v] of values) process.env[k] = v;
	}
});

// ── git, the log, rollback ───────────────────────────────────────────────────

const { execFileSync } = await import('node:child_process');
const { setVerbose } = await import('../src/exec.mjs');

/** Run git in `dir` with an identity, so commits work on a bare CI box. */
const sh = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();

/** An ota repo that is also a git repo with everything committed. @returns {Promise<{dir: string, sha: string}>} */
async function gitRepo(files = {}, config = {}) {
	const dir = await otaRepo({ 'src/app.js': 'export default 1;', ...files }, config);
	sh(dir, 'init', '-q');
	sh(dir, 'add', '-A');
	sh(dir, 'commit', '-qm', 'first');
	return { dir, sha: sh(dir, 'rev-parse', 'HEAD') };
}

const LOG = '.asc/ota-log.json';
/** @param {object} over */
const row = (over) => ({ updateId: 'upd-a', group: 'grp-a', platform: 'ios', branch: 'production', environment: 'production', runtime: '1.2.0', commit: null, dirty: false, message: 'm', at: '2026-10-01T00:00:00.000Z', ...over });
const envExecArgs = async () => (await calls()).find((c) => c.args.includes('env:exec')).args.join(' ');

test('a clean tree publishes with the short sha in the message and the full sha handed to the inner half', async () => {
	setBin('npx', [['env:exec', { out: '' }]]);
	const { dir, sha } = await gitRepo();
	const { code } = await ota({ dir, flags: { message: 'fix paywall copy' } });
	assert.equal(code, 0);
	const args = await envExecArgs();
	const b64 = args.match(/--message-b64 (\S+)/)[1];
	assert.equal(Buffer.from(b64, 'base64').toString(), `fix paywall copy (${sha.slice(0, 7)})`);
	assert.match(args, new RegExp(`--commit ${sha}`));
	assert.doesNotMatch(args, /--dirty/);
});

test('a sha the operator already typed is not appended twice', async () => {
	setBin('npx', [['env:exec', { out: '' }]]);
	const { dir, sha } = await gitRepo();
	await ota({ dir, flags: { message: `fix ${sha.slice(0, 7)}` } });
	const b64 = (await envExecArgs()).match(/--message-b64 (\S+)/)[1];
	assert.equal(Buffer.from(b64, 'base64').toString(), `fix ${sha.slice(0, 7)}`);
});

test('uncommitted tracked changes refuse the publish; --allow-dirty ships them marked dirty', async () => {
	setBin('npx', [['env:exec', { out: '' }]]);
	const { dir, sha } = await gitRepo();
	await writeFile(join(dir, 'src/app.js'), 'export default 2;');
	await assert.rejects(() => ota({ dir, flags: { message: 'fix' } }), /uncommitted changes under the app dir would ship/);

	const { code, out } = await ota({ dir, flags: { message: 'fix', 'allow-dirty': true } });
	assert.equal(code, 0);
	assert.match(out, /1 uncommitted change\(s\) would ship: src\/app\.js/);
	assert.match(out, /--allow-dirty: publishing uncommitted changes/);
	const args = await envExecArgs();
	assert.match(args, /--dirty/);
	assert.equal(Buffer.from(args.match(/--message-b64 (\S+)/)[1], 'base64').toString(), `fix (${sha.slice(0, 7)}+dirty)`);
});

test('untracked paths warn but do not refuse; ignorePaths and .asc/ never count', async () => {
	setBin('npx', [['env:exec', { out: '' }]]);
	const { dir } = await gitRepo({}, { ota: { requiredEnv: [], ignorePaths: ['research/'] } });
	await writeFiles(dir, { 'scratch/notes.txt': 'x', 'research/data.csv': 'x', '.asc/ota-log.json': '[]' });
	await writeFile(join(dir, '.asc/native-lock.json'), JSON.stringify(await lock(dir)));
	const { code, out } = await ota({ dir, flags: { message: 'fix' } });
	assert.equal(code, 0);
	assert.match(out, /1 untracked path\(s\) under the app dir — bundled if anything imports them: scratch\//);
	assert.doesNotMatch(out, /research|uncommitted/);
});

test('--check names the commit and what changed since the last logged update', async () => {
	const { dir, sha } = await gitRepo();
	await writeFiles(dir, { [LOG]: [row({ updateId: 'upd-old', commit: sha })] });
	await writeFile(join(dir, 'src/app.js'), 'export default 3;');
	sh(dir, 'commit', '-qam', 'second');
	const { code, out } = await ota({ dir, flags: { check: true } });
	assert.equal(code, 0);
	assert.match(out, new RegExp(`commit ${sh(dir, 'rev-parse', '--short=7', 'HEAD')}`));
	assert.match(out, new RegExp(`last logged update on production: upd-old from ${sha.slice(0, 7)} \\(2026-10-01\\)`));
	assert.match(out, /changed since that update:\n\s+src\/app\.js/);
});

test('--check says so when nothing changed, when the logged commit is unknown, and when there is no repo', async () => {
	const { dir, sha } = await gitRepo();
	await writeFiles(dir, { [LOG]: [row({ commit: sha })] });
	assert.match((await ota({ dir, flags: { check: true } })).out, /no committed changes under the app dir since that update/);

	await writeFiles(dir, { [LOG]: [row({ commit: 'deadbeef'.repeat(5) })] });
	assert.match((await ota({ dir, flags: { check: true } })).out, /deadbee is not in this clone/);

	await writeFiles(dir, { [LOG]: [row({ commit: null })] });
	assert.match((await ota({ dir, flags: { check: true } })).out, /from an unrecorded commit/);

	const bare = await otaRepo();
	assert.match((await ota({ dir: bare, flags: { check: true } })).out, /not a git work tree/);
});

test('--check compares against the update the branch serves, even one published outside ship ota', async () => {
	const { dir, sha: first } = await gitRepo();
	await writeFiles(dir, { [LOG]: [row({ updateId: 'upd-old', commit: first })] });
	await writeFile(join(dir, 'src/live.js'), 'export default "live";');
	sh(dir, 'add', '-A');
	sh(dir, 'commit', '-qm', 'live via plain eas update');
	const live = sh(dir, 'rev-parse', 'HEAD');
	await writeFile(join(dir, 'src/app.js'), 'export default 4;');
	sh(dir, 'commit', '-qam', 'not live yet');

	const manifest = async () =>
		new Response(JSON.stringify({ id: 'upd-eas', createdAt: '2026-11-27T10:00:00.000Z', metadata: { updateGroup: 'grp-eas' } }));
	setBin('npx', [['update:view grp-eas', { out: JSON.stringify([{ id: 'upd-eas', platform: 'ios', gitCommitHash: live }]) }]]);
	const { code, out } = await ota({ dir, flags: { check: true }, fetch: manifest });
	assert.equal(code, 0);
	assert.match(out, new RegExp(`production serves upd-eas from ${live.slice(0, 7)} \\(2026-11-27\\)`));
	assert.match(out, /upd-eas is not in \.asc\/ota-log\.json — published outside `ship ota`/);
	// What is already live is not listed again; only the commit after it is.
	assert.match(out, /changed since that update:\n\s+src\/app\.js/);
	assert.doesNotMatch(out, /src\/live\.js/);
	assert.doesNotMatch(out, /last logged update/);

	// A served update the log does know needs no eas call and no warning.
	const known = async () => new Response(JSON.stringify({ id: 'upd-old' }));
	const again = await ota({ dir, flags: { check: true }, fetch: known });
	assert.match(again.out, new RegExp(`production serves upd-old from ${first.slice(0, 7)} \\(2026-10-01\\)`));
	assert.doesNotMatch(again.out, /not in \.asc/);
	assert.equal((await calls()).filter((c) => c.args.includes('update:view')).length, 0);
});

test('--check falls back to the log when the update server cannot be read', async () => {
	const { dir, sha } = await gitRepo();
	await writeFiles(dir, { [LOG]: [row({ updateId: 'upd-old', commit: sha })] });
	const { out } = await ota({ dir, flags: { check: true } });
	assert.match(out, /could not read what production serves — comparing against the log/);
	assert.match(out, /last logged update on production: upd-old/);
});

test('the inner half logs what the branch now serves, with the commit it was handed', async () => {
	innerBins();
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	setBin('npx', [
		['expo export', { out: '', files: { 'dist/_expo/static/js/ios/index-abc.hbc': BUNDLE('rc-key-value') } }],
		['eas-cli@latest update', { out: JSON.stringify([{ id: 'upd-1', group: 'grp-1', platform: 'ios' }]) }],
	]);
	const dir = await otaRepo();
	await ota({ dir, flags: { inner: true, commit: 'abc1234def', dirty: true, 'message-b64': Buffer.from('fix').toString('base64') }, fetch: served('upd-1') });
	const [entry] = JSON.parse(await readFile(join(dir, LOG), 'utf8'));
	assert.deepEqual({ ...entry, at: 'x' }, { updateId: 'upd-1', group: 'grp-1', platform: 'ios', branch: 'production', environment: 'production', runtime: '1.2.0', commit: 'abc1234def', dirty: true, message: 'fix', at: 'x' });

	await ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') }, fetch: served('upd-1') });
	assert.equal(JSON.parse(await readFile(join(dir, LOG), 'utf8'))[1].commit, null, 'no --commit, no commit');
});

test('an unreadable or non-array log is read as empty, never a refusal', async () => {
	setBin('npx', [['env:exec', { out: '' }]]);
	const dir = await otaRepo({ [LOG]: '{not json' });
	assert.equal((await ota({ dir, flags: { message: 'fix' } })).code, 0);
	await writeFiles(dir, { [LOG]: { not: 'an array' } });
	assert.equal((await ota({ dir, flags: { message: 'fix' } })).code, 0);
});

test('a publish ends on one summary line and the ota.after reminder', async () => {
	setBin('npx', [['env:exec', { out: '', files: { [LOG]: JSON.stringify([row({ updateId: 'upd-9', commit: 'abcdef0123', dirty: true })]) } }]]);
	const dir = await otaRepo({}, { ota: { requiredEnv: [], after: 'add a register entry' } });
	const { out } = await ota({ dir, flags: { message: 'fix' } });
	assert.match(out, /PUBLISHED +upd-9 · ios · production · runtime 1\.2\.0 · abcdef0\+dirty/);
	assert.match(out, /NEXT +add a register entry/);
});

test('ota.after {run} gets the update in its environment, and a failure is only a warning', async () => {
	setBin('npx', [['env:exec', { out: '', files: { [LOG]: JSON.stringify([row({ updateId: 'upd-9', commit: null })]) } }]]);
	const dir = await otaRepo({}, { ota: { requiredEnv: [], after: { run: 'echo "$SHIP_OTA_ID/$SHIP_OTA_GROUP/$SHIP_OTA_BRANCH" > after.txt; exit 3' } } });
	const { code, out } = await ota({ dir, flags: { message: 'fix' } });
	assert.equal(code, 0);
	assert.match(out, /runtime 1\.2\.0 · no commit/);
	assert.equal((await readFile(join(dir, 'after.txt'), 'utf8')).trim(), 'upd-9/grp-a/production');
	assert.match(out, /ota.after exited 3 — the update is live regardless/);
});

test('ota.after does nothing when the publish logged nothing', async () => {
	setBin('npx', [['env:exec', { out: '' }]]);
	const dir = await otaRepo({}, { ota: { requiredEnv: [], after: 'never printed' } });
	const { out } = await ota({ dir, flags: { message: 'fix' } });
	assert.doesNotMatch(out, /never printed|PUBLISHED/);
});

test('eas-cli\'s upgrade banner is dropped from the piped env:exec output', async () => {
	setBin('npx', [['env:exec', { out: 'inner output\n', err: '★ eas-cli@99.0.0 is now available.\nTo upgrade, run:\nnpm install -g eas-cli\nProceeding with outdated version.\n' }]]);
	const dir = await otaRepo();
	const { out } = await ota({ dir, flags: { message: 'fix' } });
	assert.match(out, /inner output/);
	assert.doesNotMatch(out, /is now available/);
});

test('expo export is quiet unless --verbose, and a failing export shows its own last lines', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	setBin('npx', [
		['expo export', { out: 'asset-line-1\n', files: { 'dist/_expo/static/js/ios/index-abc.hbc': BUNDLE('rc-key-value') } }],
		['eas-cli@latest update', { out: JSON.stringify([{ id: 'upd-1', platform: 'ios' }]) }],
	]);
	const dir = await otaRepo();
	const flags = { inner: true, 'message-b64': Buffer.from('fix').toString('base64') };
	assert.doesNotMatch((await ota({ dir, flags, fetch: served('upd-1') })).out, /asset-line-1/);
	setVerbose(true);
	try {
		assert.equal((await ota({ dir, flags, fetch: served('upd-1') })).code, 0);
	} finally {
		setVerbose(false);
	}

	setBin('npx', [['expo export', { out: '', err: 'Metro: Unable to resolve module ./gone\n', code: 1 }]]);
	await assert.rejects(() => ota({ dir, flags }), (err) => /expo export failed for ios \(exit 1\)/.test(err.message) && /Unable to resolve/.test(err.hint));
});

test('an export the OOM killer took retries once at 2 workers; a set count is not second-guessed', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	const dir = await otaRepo();
	const flags = { inner: true, 'message-b64': Buffer.from('fix').toString('base64') };
	setBin('npx', [
		['expo export.*--max-workers 2', { out: '', files: { 'dist/_expo/static/js/ios/index-abc.hbc': BUNDLE('rc-key-value') } }],
		['expo export', { out: '', err: 'Killed\n', code: 137 }],
		['eas-cli@latest update', { out: JSON.stringify([{ id: 'upd-1', platform: 'ios' }]) }],
	]);
	const { code, out } = await ota({ dir, flags, fetch: served('upd-1') });
	assert.equal(code, 0);
	assert.match(out, /expo export ran out of memory for ios \(exit 137, killed\) — retrying with --max-workers 2/);
	assert.match(out, /"maxWorkers": 2/);
	assert.equal((await calls()).filter((c) => c.args.includes('export')).length, 2);

	await assert.rejects(
		() => ota({ dir, flags: { ...flags, 'max-workers': 3 }, fetch: served('upd-1') }),
		(err) => /ran out of memory for ios \(exit 137 — the OS killed it at --max-workers 3\)/.test(err.message) && /--max-workers 1/.test(err.hint),
	);
	assert.equal((await calls()).filter((c) => c.args.includes('export')).length, 1);

	await assert.rejects(() => ota({ dir, flags: { ...flags, 'max-workers': 'lots' } }), /--max-workers must be a whole number/);
});

test('--max-workers and ota.maxWorkers reach the inner half', async () => {
	setBin('npx', [['env:exec', { out: '' }]]);
	const { dir } = await gitRepo({}, { ota: { requiredEnv: [], maxWorkers: 2 } });
	await ota({ dir, flags: { message: 'fix' } });
	assert.match(await envExecArgs(), /--max-workers 2/);
	await ota({ dir, flags: { message: 'fix', 'max-workers': 1 } });
	assert.match(await envExecArgs(), /--max-workers 1/);
});

test('--check reads the served update defensively: no url, no id, no group, a failed or odd eas answer', async () => {
	const { dir, sha } = await gitRepo();
	await writeFiles(dir, { [LOG]: [row({ updateId: 'upd-old', commit: sha })] });
	const check = (fetch) => ota({ dir, flags: { check: true }, fetch });

	// A manifest with no id of its own is not an answer: the log is used.
	assert.match((await check(async () => new Response('{"createdAt":"x"}'))).out, /could not read what production serves/);

	// Unlogged, no group: nothing to ask eas, so the commit is unknown and there is no date.
	setBin('npx', []);
	const bare = (await check(async () => new Response('{"id":"upd-x"}'))).out;
	assert.match(bare, /production serves upd-x from an unrecorded commit\n/);
	assert.doesNotMatch(bare, /changed since/);

	// eas refuses, or answers with something that is not a list: still unknown, never a crash.
	const grouped = async () => new Response('{"id":"upd-y","metadata":{"updateGroup":"grp-y"}}');
	setBin('npx', [['update:view', { out: '', code: 1 }]]);
	assert.match((await check(grouped)).out, /production serves upd-y from an unrecorded commit/);
	setBin('npx', [['update:view', { out: '{"not":"a list"}' }]]);
	assert.match((await check(grouped)).out, /production serves upd-y from an unrecorded commit/);

	// A dirty publish carries eas's trailing "*"; the commit is the sha without it.
	setBin('npx', [['update:view', { out: JSON.stringify([{ id: 'other', platform: 'ios', gitCommitHash: `${sha}*` }]) }]]);
	const dirty = (await check(grouped)).out;
	assert.match(dirty, new RegExp(`production serves upd-y from ${sha.slice(0, 7)}`));
	assert.match(dirty, /no committed changes under the app dir since that update/);

	// No expo.platforms: the served manifest is asked for ios.
	await writeFiles(dir, { 'app.json': { expo: { name: 'Demo', version: '1.2.0', updates: { url: 'https://u.expo.dev/proj-1' } } } });
	sh(dir, 'commit', '-qam', 'no platforms');
	await writeFile(join(dir, '.asc/native-lock.json'), JSON.stringify(await lock(dir)));
	/** @type {string|null} */
	let asked = null;
	await check(async (_url, init) => {
		asked = init.headers['expo-platform'];
		return new Response('{"id":"upd-old"}');
	});
	assert.equal(asked, 'ios');

	// No expo.updates.url either: nothing to ask, the log stands.
	await writeFiles(dir, { 'app.json': { expo: { name: 'Demo', version: '1.2.0' } } });
	sh(dir, 'commit', '-qam', 'no url');
	await writeFile(join(dir, '.asc/native-lock.json'), JSON.stringify(await lock(dir)));
	assert.match((await check(grouped)).out, /last logged update on production: upd-old/);
});

test('--max-workers false is Metro\'s default, not a count', async () => {
	setBin('npx', [['env:exec', { out: '' }]]);
	const { dir } = await gitRepo();
	await ota({ dir, flags: { message: 'fix', 'max-workers': false } });
	assert.doesNotMatch(await envExecArgs(), /--max-workers/);
});

// rollback

const republished = (id, group) => [['update:republish', { out: JSON.stringify([{ id, group, platform: 'ios' }]) }]];

test('--rollback with no id republishes the group before the current one and logs it as a rollback', async () => {
	setBin('npx', republished('upd-r', 'grp-r'));
	const dir = await otaRepo({ [LOG]: [row({ updateId: 'upd-a', group: 'grp-a', commit: 'aaaaaaa111' }), row({ updateId: 'upd-b', group: 'grp-b' })] });
	const { code, out } = await ota({ dir, flags: { rollback: true }, fetch: served('upd-r') });
	assert.equal(code, 0);
	const args = (await calls()).find((c) => c.args.includes('update:republish')).args.join(' ');
	assert.match(args, /--group grp-a --destination-branch production --platform ios --message rollback to upd-a \(aaaaaaa\) --json --non-interactive/);
	assert.match(out, /ROLLED BACK +upd-r · ios · production · runtime 1\.2\.0 · aaaaaaa/);
	const log = JSON.parse(await readFile(join(dir, LOG), 'utf8'));
	assert.equal(log.length, 3);
	assert.equal(log[2].rollbackOf, 'grp-a');
	assert.equal(log[2].commit, 'aaaaaaa111');
});

test('--rollback <id> takes a logged update id or a bare group id', async () => {
	setBin('npx', republished('upd-r', 'grp-r'));
	const dir = await otaRepo({ [LOG]: [row({ updateId: 'upd-a', group: 'grp-a' })] });
	await ota({ dir, flags: { rollback: 'upd-a' }, fetch: served('upd-r') });
	assert.match((await calls()).find((c) => c.args.includes('update:republish')).args.join(' '), /--group grp-a .*--message rollback to upd-a --json/);

	await ota({ dir, flags: { rollback: 'grp-unlogged' }, fetch: served('upd-r') });
	assert.match((await calls()).find((c) => c.args.includes('update:republish')).args.join(' '), /--group grp-unlogged .*--message rollback to grp-unlogged --json/);
});

test('--rollback refuses with nothing earlier, a group-less row, or another runtime', async () => {
	const none = await otaRepo({ [LOG]: [row({})] });
	await assert.rejects(() => ota({ dir: none, flags: { rollback: true } }), /no earlier update on production/);
	const empty = await otaRepo();
	await assert.rejects(() => ota({ dir: empty, flags: { rollback: true } }), /no earlier update on production/);

	const groupless = await otaRepo({ [LOG]: [row({ updateId: 'upd-x', group: null })] });
	await assert.rejects(() => ota({ dir: groupless, flags: { rollback: 'upd-x' } }), /logged without an update group/);

	const old = await otaRepo({ [LOG]: [row({ updateId: 'upd-old', runtime: '1.1.0' }), row({ updateId: 'upd-b', group: 'grp-b' })] });
	await assert.rejects(() => ota({ dir: old, flags: { rollback: 'previous' } }), /built for runtime 1\.1\.0; 1\.2\.0 binaries would never load it/);
});

test('--rollback reports a failed republish, publishes nothing on --dry-run, and checks what is served', async () => {
	const dir = await otaRepo({ [LOG]: [row({}), row({ updateId: 'upd-b', group: 'grp-b' })] });
	setBin('npx', [['update:republish', { out: '', err: 'no such group', code: 1 }]]);
	await assert.rejects(() => ota({ dir, flags: { rollback: true } }), /eas update:republish failed \(exit 1\)/);

	setDryRun(true);
	try {
		assert.match((await ota({ dir, flags: { rollback: true } })).out, /dry run — nothing republished/);
	} finally {
		setDryRun(false);
	}

	setBin('npx', republished('upd-r', 'grp-r'));
	await assert.rejects(() => ota({ dir, flags: { rollback: true }, fetch: served('upd-other') }), /serves upd-other for ios, not the upd-r just published/);
});

test('--rollback on an app with several platforms republishes "all"', async () => {
	setBin('npx', [['update:republish', { out: JSON.stringify([{ id: 'r1', group: 'g', platform: 'ios' }, { id: 'r2', group: 'g', platform: 'android' }]) }]]);
	const dir = await otaRepo({ 'app.json': { expo: { ...APP_JSON.expo, platforms: ['ios', 'android'] } }, [LOG]: [row({}), row({ updateId: 'upd-b', group: 'grp-b' })] });
	const byPlatform = async (_url, opts) => new Response(`{"id":"${opts.headers['expo-platform'] === 'android' ? 'r2' : 'r1'}"}`);
	const { code } = await ota({ dir, flags: { rollback: true }, fetch: byPlatform });
	assert.equal(code, 0);
	assert.match((await calls()).find((c) => c.args.includes('update:republish')).args.join(' '), /--platform all/);
});

test('a repo with no commit yet, a long untracked list and a null ota block still report, not crash', async () => {
	const dir = await otaRepo({}, { ota: null });
	sh(dir, 'init', '-q');
	await writeFiles(dir, Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`u${i}/f.txt`, 'x'])));
	const { out } = await ota({ dir, flags: { check: true } });
	assert.match(out, /commit none yet/);
	assert.match(out, /, … \d+ more/);
});

test('an export that fails with only stdout still shows its last lines', async () => {
	process.env.EXPO_PUBLIC_RC_IOS_KEY = 'rc-key-value';
	setBin('npx', [['expo export', { out: 'Error: config plugin threw\n', code: 1 }]]);
	const dir = await otaRepo();
	await assert.rejects(
		() => ota({ dir, flags: { inner: true, 'message-b64': Buffer.from('fix').toString('base64') } }),
		(err) => /config plugin threw/.test(err.hint),
	);
});

test('--rollback on an app.json with no platforms republishes "all"; ota.after gets empty group and commit', async () => {
	setBin('npx', [['update:republish', { out: JSON.stringify([{ id: 'r1', platform: 'ios' }, { id: 'r2', platform: 'android' }]) }]]);
	const dir = await otaRepo(
		{ 'app.json': { expo: { name: 'Demo', version: '1.2.0', updates: { url: 'https://u.expo.dev/proj-1' } } }, [LOG]: [row({}), row({ updateId: 'upd-b', group: 'grp-b' })] },
		{ ota: { requiredEnv: [], after: { run: 'echo "[$SHIP_OTA_GROUP][$SHIP_OTA_COMMIT]" > after.txt' } } },
	);
	const byPlatform = async (_url, opts) => new Response(`{"id":"${opts.headers['expo-platform'] === 'android' ? 'r2' : 'r1'}"}`);
	const { code } = await ota({ dir, flags: { rollback: true }, fetch: byPlatform });
	assert.equal(code, 0);
	assert.match((await calls()).find((c) => c.args.includes('update:republish')).args.join(' '), /--platform all/);
	assert.equal((await readFile(join(dir, 'after.txt'), 'utf8')).trim(), '[][]');
});
