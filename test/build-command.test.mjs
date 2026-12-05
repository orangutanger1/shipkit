// `ship build` — the EAS invocation and, the reason this is a command at all,
// the native baseline it leaves behind for `ship ota` to diff against.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { calls, capture, fakeBins, fakeHome, inDir, repo, resetCalls, setBin } from './fixtures/cmd.mjs';

await fakeHome();
await fakeBins(['npx']);

const { run } = await import('../src/commands/build.mjs');
const { setDryRun } = await import('../src/exec.mjs');

const CONFIG = { name: 'Demo', bundleId: 'com.demo.app', version: '1.2.0', eas: { profile: 'production', platform: 'ios' } };
const APP_JSON = { expo: { version: '1.2.0', platforms: ['ios'], ios: { bundleIdentifier: 'com.demo.app' } } };
const PKG = { name: 'demo', dependencies: { 'expo-updates': '~0.25.0', react: '19.0.0' } };

/** @param {{flags?: object, dir: string, args?: string[]}} opts */
async function build({ flags = {}, dir, args = [] }) {
	await resetCalls();
	setBin('npx', [['eas-cli@latest build', { out: '' }]]);
	const { result, out } = await capture(() => inDir(dir, () => run({ args, flags })));
	return { code: result, out };
}

const buildRepo = (files = {}) => repo({ config: CONFIG, files: { 'app.json': APP_JSON, 'package.json': PKG, ...files }, prefix: 'ship-build-' });
const lockOf = (dir) => readFile(join(dir, '.asc', 'native-lock.json'), 'utf8').then(JSON.parse);

test('build takes no arguments and refuses --local on this host', async () => {
	const dir = await buildRepo();
	await assert.rejects(() => build({ dir, args: ['now'] }), /unexpected argument "now"/);
	await assert.rejects(() => build({ dir, flags: { local: true } }), /local iOS builds are not possible on this host/);
});

test('a build records the native baseline OTA is judged against', async () => {
	const dir = await buildRepo();
	const { code, out } = await build({ dir });
	assert.equal(code, 0);
	const lock = await lockOf(dir);
	assert.equal(lock.version, '1.2.0');
	assert.equal(lock.profile, 'production');
	assert.equal(lock.queued, false);
	assert.deepEqual(Object.keys(lock.deps), ['expo-updates'], 'only the native dependencies are pinned');
	assert.match(out, /no baseline on record yet/);
	assert.match(out, /native baseline written/);

	const eas = (await calls())[0];
	assert.deepEqual(eas.args.slice(1), ['eas-cli@latest', 'build', '--platform', 'ios', '--profile', 'production', '--non-interactive']);
});

test('a second build reports the baseline it replaces', async () => {
	const dir = await buildRepo();
	await build({ dir });
	const { out } = await build({ dir });
	assert.match(out, /previous baseline: 1.2.0 recorded/);
});

test('--no-wait queues the build and says the baseline is a queue-time one', async () => {
	const dir = await buildRepo();
	const { code, out } = await build({ dir, flags: { 'no-wait': true } });
	assert.equal(code, 0);
	assert.equal((await lockOf(dir)).queued, true);
	assert.match(out, /not waiting/);
	assert.match(out, /baseline recorded at queue time/);
	assert.ok((await calls())[0].args.includes('--no-wait'));

	const explicit = await buildRepo();
	await build({ dir: explicit, flags: { wait: 'false' } });
	assert.equal((await lockOf(explicit)).queued, true);
});

test('--json prints a summary instead of eas output', async () => {
	const dir = await buildRepo();
	const { out } = await build({ dir, flags: { json: true, profile: 'preview' } });
	const summary = JSON.parse(out.slice(out.indexOf('{')));
	assert.equal(summary.profile, 'preview');
	assert.equal(summary.version, '1.2.0');
});

test('--dry-run queues nothing and leaves the lock exactly as it was', async () => {
	const dir = await buildRepo();
	setDryRun(true);
	try {
		const { code, out } = await build({ dir, flags: { json: true } });
		assert.equal(code, 0);
		assert.match(out, /native baseline left exactly as it was/);
		assert.equal(JSON.parse(out.slice(out.indexOf('{'))).dryRun, true);
		assert.ok(!existsSync(join(dir, '.asc', 'native-lock.json')));
	} finally {
		setDryRun(false);
	}
});

// Real git: the worktree and size checks read what git reports, so a fake
// binary would only test the fake.
const { execFileSync } = await import('node:child_process');
const { writeFile, mkdir } = await import('node:fs/promises');
/** @param {string} dir @param {...string} args */
const git = (dir, ...args) =>
	execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { stdio: 'pipe' }).toString();
/** @param {string} dir */
const commitAll = (dir) => {
	git(dir, 'init', '-q', '-b', 'main');
	git(dir, 'add', '-A');
	git(dir, 'commit', '-qm', 'init');
};

test('a finished build says it is not on TestFlight yet and names the next command', async () => {
	const dir = await buildRepo();
	const { out } = await build({ dir });
	assert.match(out, /built, not uploaded — next: ship submit --testflight/);

	const queued = await buildRepo();
	const { out: q } = await build({ dir: queued, flags: { 'no-wait': true } });
	assert.match(q, /queued, not uploaded/);
});

test('a worktree with no baseline points at the main checkout\'s baseline', async () => {
	const main = await buildRepo({ '.gitignore': '.asc/\n' });
	commitAll(main);
	await mkdir(join(main, '.asc'), { recursive: true });
	await writeFile(join(main, '.asc', 'native-lock.json'), '{"version":"1.1.0"}');
	const wt = `${main}-wt`;
	git(main, 'worktree', 'add', '-q', '-b', 'feat', wt);

	const { out } = await build({ dir: wt });
	assert.match(out, /no baseline on record yet/);
	assert.match(out, /this is a git worktree; the main checkout has its own baseline/);
	assert.ok(out.includes(join(main, '.asc', 'native-lock.json')));

	// The main checkout itself is not a linked worktree: no warning there.
	await writeFile(join(main, '.asc', 'native-lock.json'), '');
	const { out: m } = await build({ dir: main });
	assert.doesNotMatch(m, /this is a git worktree/);
});

test('a large tracked tree is named before upload until .easignore drops .git', async () => {
	process.env.SHIP_UPLOAD_WARN_MB = '1';
	try {
		const { run: freshRun } = await import(`../src/commands/build.mjs?mb=${Date.now()}`);
		const dir = await buildRepo({ 'ml/weights.bin': 'x'.repeat(2_000_000), 'store/a.png': 'y'.repeat(10) });
		commitAll(dir);
		const once = async () => {
			await resetCalls();
			setBin('npx', [['eas-cli@latest build', { out: '' }]]);
			return (await capture(() => inDir(dir, () => freshRun({ args: [], flags: {} })))).out;
		};

		const none = await once();
		assert.match(none, /EAS will upload ~2 MB/);
		assert.match(none, /2 MB {2}ml\//, 'largest entry listed first');
		assert.match(none, /add a \.easignore with \.git/);

		// Excluding the folder is not enough: it still rides along inside .git.
		await writeFile(join(dir, '.easignore'), 'ml/\nstore/\n');
		assert.match(await once(), /add \.git to \.easignore/);

		// eas-cli asks ignore().ignores('.git'): a trailing slash never matches it.
		await writeFile(join(dir, '.easignore'), 'ml/\n/.git/\n');
		assert.match(await once(), /write \.git in \.easignore, not \.git\//);

		await writeFile(join(dir, '.easignore'), 'ml/\n/.git\n');
		assert.doesNotMatch(await once(), /EAS will upload/);
	} finally {
		delete process.env.SHIP_UPLOAD_WARN_MB;
	}
});

test('easignoreDropsGit matches eas-cli: bare .git only, last rule wins', async () => {
	const { easignoreDropsGit } = await import('../src/commands/build.mjs');
	for (const r of ['.git', '/.git', '**/.git', '.git*', '# x\nml/\n.git'])
		assert.equal(easignoreDropsGit(r).ignored, true, r);
	for (const r of ['.git/', '/.git/', 'ml/', '', '.git\n!.git', '# .git'])
		assert.equal(easignoreDropsGit(r).ignored, false, r);
	assert.equal(easignoreDropsGit('.git/').slashOnly, true);
	assert.equal(easignoreDropsGit('ml/').slashOnly, false);
});
