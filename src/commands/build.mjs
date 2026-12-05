// EAS cloud build — plus the native fingerprint baseline that `ship ota` reads.
//
// The eas invocation is the boring half. The reason this is a command and not a
// shell alias is the lock written afterwards: without a baseline captured at the
// moment a binary was built, `ship ota` has nothing to diff the working tree
// against and must refuse every update. Build is therefore the only writer of
// .asc/native-lock.json, and OTA is only ever as trustworthy as this step.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { loadConfig, resolveVersion } from '../config.mjs';
import { eas } from '../exec.mjs';
import { ShipError, c, good, heading, info, note, step, warn } from '../log.mjs';
import { linkedWorktree, trackedSize } from '../lib/git.mjs';
import { nativeConfigFingerprint, nativeFingerprint, readLock, writeLock } from '../lib/native.mjs';

/** @typedef {import('../lib/util.mjs').Flags} Flags */

/** Above this many tracked megabytes with no .easignore, say what is being uploaded. */
const UPLOAD_WARN_MB = Number(process.env.SHIP_UPLOAD_WARN_MB) || 250;

export const help = `
${c.bold('ship build')} ${c.dim('— EAS cloud build for iOS, and the OTA baseline it leaves behind')}

${c.dim('usage:')} ship build [flags]

Runs ${c.cyan('eas build')} against the app in this repo, then records the native
dependency + expo-config fingerprint of the tree that was built. That record is
what lets ${c.cyan('ship ota')} tell a safe JS-only update from one that would crash
every installed client.

${c.bold('Flags')}
  ${c.cyan('--profile <name>')}  EAS build profile            ${c.dim('(default: eas.profile from ship.config.json)')}
  ${c.cyan('--version <v>')}     marketing version to record  ${c.dim('(default: app.json expo.version)')}
  ${c.cyan('--no-wait')}         queue the build and return instead of waiting
  ${c.cyan('--json')}            print a machine-readable summary, silence eas logs
  ${c.cyan('--dry-run')}         show the eas command, queue nothing, touch no lock

${c.bold('Notes')}
  ${c.dim('--local is rejected: local iOS builds need macOS + Xcode.')}
  ${c.dim('With --no-wait the baseline is recorded at queue time, not build time.')}
  ${c.dim('A build is not on TestFlight until it is uploaded: `ship submit --testflight`.')}
  ${c.dim(`Warns when git tracks over ${UPLOAD_WARN_MB} MB and .easignore does not drop .git (EAS uploads it; write .git, not .git/).`)}
`;

/** @param {number} bytes */
const mb = (bytes) => `${Math.round(bytes / 1e6)} MB`;

/**
 * Whether eas-cli will delete `.git` from its clone: it asks the `ignore`
 * package `ignores('.git')`, and there a pattern with a trailing slash matches
 * directories only, which the bare path `.git` is not. So `.git/` and `/.git/`
 * keep `.git` in the upload (glovebox build 56, 2026-12-04: still 1012 MB).
 * Last matching rule wins, as in gitignore.
 * @param {string} rules
 * @returns {{ ignored: boolean, slashOnly: boolean }}
 */
export function easignoreDropsGit(rules) {
	let ignored = false;
	let slashOnly = false;
	for (const raw of rules.split('\n')) {
		const line = raw.trim();
		if (!line || line.startsWith('#')) continue;
		const negated = line.startsWith('!');
		const body = (negated ? line.slice(1) : line).replace(/^(\*\*\/|\/)/, '');
		const glob = (pat) =>
			new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);
		if (glob(body).test('.git')) {
			ignored = !negated;
			if (!negated) slashOnly = false;
		} else if (!negated && body.endsWith('/') && glob(body.slice(0, -1)).test('.git')) {
			slashOnly = true;
		}
	}
	return { ignored, slashOnly: !ignored && slashOnly };
}

/**
 * What eas-cli uploads, read from its source (vcs/clients/git.js): a
 * `git clone --depth 1` of the repo, so its `.git` holds every file tracked
 * at HEAD. A .easignore deletes the ignored files from the copy, but deletes
 * `.git` itself only when it names `.git`. So excluding `ml/` in .easignore
 * still uploads `ml/` — inside `.git`. That is how glovebox's 1.3.4 build
 * (2026-12-04) sent 1012 MB, with a .easignore that listed every large folder.
 *
 * Warns when git tracks more than the threshold and `.git` will ride along,
 * with the entries that are actually large.
 * @param {string} appDir
 */
async function warnLargeUpload(appDir) {
	const easignore = join(appDir, '.easignore');
	const rules = existsSync(easignore) ? await readFile(easignore, 'utf8') : null;
	const git = rules === null ? null : easignoreDropsGit(rules);
	if (git?.ignored) return;
	const size = await trackedSize(appDir);
	if (!size || size.total < UPLOAD_WARN_MB * 1e6) return;
	warn(`EAS will upload ~${mb(size.total)}: its archive keeps .git, a clone holding every tracked file`);
	for (const { entry, bytes } of size.byEntry.slice(0, 5)) note(`${mb(bytes).padStart(8)}  ${entry}`);
	note(
		rules === null
			? 'add a .easignore with .git plus what the native build does not read — it replaces .gitignore for EAS, so copy that in too'
			: git?.slashOnly
				? 'write .git in .easignore, not .git/ — eas-cli tests the bare path .git, which a trailing-slash rule never matches'
				: 'add .git to .easignore — without it, every path .easignore excludes is still uploaded inside .git',
	);
}

/**
 * No baseline here may only mean "not in this worktree". Say where the real
 * one is, so a merge carries it instead of an OTA being judged against the
 * wrong binary.
 * @param {string} root the repo root holding .asc/
 */
async function noteWorktreeBaseline(root) {
	const wt = await linkedWorktree(root);
	if (!wt) return;
	const mainLock = join(wt.main, relative(wt.top, root), '.asc', 'native-lock.json');
	if (!existsSync(mainLock)) return;
	warn(`this is a git worktree; the main checkout has its own baseline at ${c.cyan(mainLock)}`);
	note('the baseline written here is for this branch\'s binary — carry it to the main checkout when the branch merges, or `ship ota` there keeps judging against the old one');
}

/** `--no-wait` and `--wait=false` both mean "queue it and return".
 * @param {Flags} flags
 * @returns {boolean}
 */
function wantsWait(flags) {
	if (flags['no-wait']) return false;
	return !(flags.wait === false || flags.wait === 'false');
}

/** @param {import('../lib/util.mjs').SubCtx} ctx */
export async function run({ args, flags }) {
	if (args.length)
		throw new ShipError(`build: unexpected argument "${args[0]}"`, {
			hint: 'ship build has no subcommands — see `ship build --help`',
		});

	if (flags.local)
		throw new ShipError('local iOS builds are not possible on this host', {
			hint: [
				'A local iOS build needs macOS, Xcode and codesigning tooling; this is WSL2 Linux.',
				'EAS cloud build is the path: drop --local and run `ship build` again.',
			].join('\n'),
		});

	// loadConfig() without `optional` throws instead of resolving null.
	const cfg = /** @type {import('../config.mjs').Config} */ (await loadConfig());
	const version = await resolveVersion(cfg, /** @type {string|undefined} */ (flags.version));
	const profile = String(flags.profile ?? cfg.eas.profile);
	const platform = String(cfg.eas.platform);
	const wait = wantsWait(flags);
	const json = !!flags.json;

	heading(`build ${cfg.name} ${version}`);
	info(`profile ${c.cyan(profile)} · platform ${c.cyan(platform)} · ${wait ? 'waiting for completion' : c.yellow('not waiting')}`);

	const previous = await readLock(cfg);
	if (previous) note(`previous baseline: ${previous.version} recorded ${previous.builtAt}`);
	else {
		note('no baseline on record yet — this build establishes the first one');
		await noteWorktreeBaseline(cfg.root);
	}

	await warnLargeUpload(cfg.paths.app);

	step('eas build');
	const res = await eas(
		[
			'build',
			'--platform', platform,
			'--profile', profile,
			'--non-interactive',
			...(wait ? [] : ['--no-wait']),
		],
		// In --json mode eas' own progress output would corrupt our summary, so swallow it.
		{ cwd: cfg.paths.app, mutating: true, inherit: !json, capture: json },
	);

	if (res.skipped) {
		note('dry-run: nothing queued, native baseline left exactly as it was');
		if (json)
			process.stdout.write(
				`${JSON.stringify({ app: cfg.name, version, profile, platform, dryRun: true, lock: null }, null, 2)}\n`,
			);
		return 0;
	}

	const deps = await nativeFingerprint(cfg.paths.app);
	const config = await nativeConfigFingerprint(cfg.paths.app);
	const file = await writeLock(cfg, {
		version,
		deps,
		config,
		builtAt: new Date().toISOString(),
		profile,
		queued: !wait,
	});

	good(`build ${wait ? 'finished' : 'queued'} for ${cfg.name} ${version}`);
	good(`native baseline written → ${c.cyan(file)}`);
	note(`${Object.keys(deps).length} native dependencies + ${Object.keys(config).length} native config keys pinned`);
	note('`ship ota` diffs the working tree against this file; drift means a new binary is required');
	if (!wait)
		warn(
			'baseline recorded at queue time — if this build fails, re-run `ship build` before trusting `ship ota`',
		);
	// The build lives on EAS until something uploads it. Saying so here is
	// cheaper than "I don't see it on TestFlight" an hour later.
	note(`${wait ? 'built' : 'queued'}, not uploaded — next: ${c.cyan('ship submit --testflight')} (TestFlight only) or ${c.cyan('ship submit')} (TestFlight + App Review)`);

	if (json)
		process.stdout.write(
			`${JSON.stringify(
				{
					app: cfg.name,
					version,
					profile,
					platform,
					waited: wait,
					lock: file,
					nativeDeps: Object.keys(deps).length,
					nativeConfigKeys: Object.keys(config),
				},
				null,
				2,
			)}\n`,
		);
	return 0;
}
