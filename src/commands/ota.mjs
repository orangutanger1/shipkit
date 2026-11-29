// OTA update — and the two gates that decide whether one is even legal.
//
// Gate 1 is the native graph. Both tour and idea6 recorded the same incident:
// an OTA shipped against a changed native dependency graph breaks every
// installed client, because the JS bundle references native modules the
// installed binary does not contain. The crash is instant, it happens on
// launch, and it cannot be rolled back by the users it hit — they have a binary
// that can no longer run any bundle you serve on that channel. So the diff
// against the last build's fingerprint is not advice here, it is a precondition.
//
// Gate 2 is the environment. `eas update` inlines every `EXPO_PUBLIC_*` value
// into the bundle at publish time from whatever environment the publisher
// happened to have — and run bare, that is the operator's shell, not the EAS
// environment. On 2026-08-25 that shipped glovebox an OTA with the RevenueCat
// and PostHog keys absent: the paywall button killed the process and analytics
// went silent in the same instant. So `ship ota` never publishes a bundle it
// has not read: it re-execs itself under `eas env:exec <environment>`, exports
// locally with that environment loaded, verifies every key in
// `ota.requiredEnv` reaches the bundle *by value*, publishes with
// `--environment`, and then checks the manifest the update server serves.
//
// Gate 3 is git. The bundle is the working tree, not a commit, so an
// uncommitted edit ships as surely as a committed one and leaves no record of
// which code the phones run. Uncommitted tracked changes refuse the publish
// (`--allow-dirty` overrides); every served update is logged with its commit
// in `.asc/ota-log.json`, which is also what `--rollback` reads.
import { createHash } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, readExpoConfig, resolveVersion } from '../config.mjs';
import { eas, isVerbose, run as execRun } from '../exec.mjs';
import { ShipError, c, good, heading, info, note, step, table, warn } from '../log.mjs';
import { diffStatSince, gitState } from '../lib/git.mjs';
import { otaSafety } from '../lib/native.mjs';
import { appendOtaLog, readOtaLog } from '../lib/ota-log.mjs';

/** @typedef {import('../config.mjs').Config} Config */
/** @typedef {import('../lib/util.mjs').Flags} Flags */
/** @typedef {import('../lib/util.mjs').Json} Json */
/** @typedef {import('../lib/util.mjs').JsonObject} JsonObject */
/** @typedef {Awaited<ReturnType<typeof otaSafety>>} Verdict */
/** @typedef {{kind: 'added'|'removed'|'changed'|'config', name: string, detail: string}} DriftRow */
/** One entry of `eas update --json`'s published array, as {@link verifyServed} reads it. */
/** @typedef {{platform?: string, id?: string, group?: string}} UpdateEntry */
/** @typedef {import('../lib/git.mjs').GitState} GitState */
/** @typedef {import('../lib/ota-log.mjs').OtaLogEntry} OtaLogEntry */

/** The upgrade banner eas-cli's oclif hook prints on every `env:exec`; it has no off switch. */
const EAS_UPGRADE_BANNER = /is now available\.[\s\S]*Proceeding with outdated version/;

export const help = `
${c.bold('ship ota')} ${c.dim('— publish a JS-only update, but only when that is actually safe')}

${c.dim('usage:')} ship ota --message "<what changed>" [flags]
       ship ota --rollback [previous|<update or group id>]

Diffs the working tree's native dependency + expo-config fingerprint against the
baseline ${c.cyan('ship build')} recorded. Identical graph ${c.dim('→')} the publish runs.
Any drift ${c.dim('→')} the update is refused, because installed binaries would crash.

Before publishing, the update is verified the way a phone sees it: the process
re-runs itself inside ${c.cyan('eas env:exec <environment>')}, exports the bundle with that
environment loaded, and refuses unless every key in ${c.cyan('ota.requiredEnv')} (ship.config.json)
is present in the exported bundle by value. The published update is then checked
against the manifest the update server actually serves.

The bundle is the working tree, so uncommitted changes to tracked files under the
app dir refuse the publish; untracked paths are listed as a warning. The short
commit is appended to the message, and every served update is logged to
${c.cyan('.asc/ota-log.json')} with its commit. ${c.cyan('--check')} prints the commit, the tree's
state and what changed since the update the branch actually serves (read from the
update server, so an update published outside ship still counts). ${c.cyan('ota.ignorePaths')} exempts paths;
${c.cyan('ota.after')} prints a reminder or runs a command once the update is served.

${c.bold('Flags')}
  ${c.cyan('--message <text>')}     update message  ${c.dim('(required unless --check)')}
  ${c.cyan('--branch <name>')}      EAS branch      ${c.dim('(default: eas.channel from ship.config.json)')}
  ${c.cyan('--environment <name>')} EAS environment ${c.dim('(default: eas.environment, else production)')}
  ${c.cyan('--version <v>')}        version to compare against the baseline ${c.dim('(default: app.json expo.version)')}
  ${c.cyan('--check')}              print the verdict and exit; publish nothing
  ${c.cyan('--force')}              publish despite drift ${c.dim('— this is how you brick installed clients')}
  ${c.cyan('--allow-dirty')}        publish uncommitted changes ${c.dim('(logged as dirty; the message says +dirty)')}
  ${c.cyan('--rollback [id]')}      republish an earlier update group on the branch ${c.dim('(default: the one before the current)')}
  ${c.cyan('--max-workers <n>')}    Metro workers for the export ${c.dim('(default: ota.maxWorkers, else Metro\'s; an out-of-memory export retries once at 2)')}
  ${c.cyan('--verbose')}            stream expo export's asset list instead of hiding it
  ${c.cyan('--dry-run')}            show the eas command without running it

${c.bold('Exit codes')}
  ${c.dim('0 safe (or published)  ·  1 drift detected — run `ship build` instead')}
`;

/**
 * Drift rows, flattened so one table tells the whole story.
 * @param {Verdict} verdict
 * @returns {DriftRow[]}
 */
function driftRows(verdict) {
	/** @type {DriftRow[]} */
	const rows = [];
	// verdict.current.deps is built by nativeFingerprint, so every name here
	// (drawn from Object.keys of that same object) already has a string value —
	// unlike the lock side below, which is untrusted JSON off disk and can hold
	// anything a hand-edited or stale-schema native-lock.json put there.
	for (const name of verdict.added) rows.push({ kind: 'added', name, detail: verdict.current.deps[name] });
	for (const name of verdict.removed)
		rows.push({ kind: 'removed', name, detail: verdict.lock?.deps?.[name] ?? '' });
	for (const name of verdict.changed)
		rows.push({
			kind: 'changed',
			name,
			detail: `${verdict.lock?.deps?.[name] ?? '?'} → ${verdict.current.deps[name]}`,
		});
	for (const key of verdict.configChanged) rows.push({ kind: 'config', name: key, detail: 'expo config key changed' });
	return rows;
}

/** @type {Record<DriftRow['kind'], (s: string) => string>} */
const KIND_COLOUR = { added: c.green, removed: c.red, changed: c.yellow, config: c.magenta };

/**
 * eas prefixes warnings sometimes; take the JSON wherever it starts.
 * @param {string} text
 * @returns {Json|null}
 */
function salvageJSON(text) {
	const t = String(text).trim();
	for (const start of [0, t.search(/[[{]/)]) {
		if (start < 0) continue;
		try {
			return JSON.parse(t.slice(start));
		} catch {
			/* try the next candidate */
		}
	}
	return null;
}

/**
 * The entries `eas update` / `update:republish --json` answered with, or the
 * refusal naming the command and eas's own last lines.
 * @param {import('../exec.mjs').RunResult} res
 * @param {string} what
 * @returns {UpdateEntry[]}
 */
function publishedEntries(res, what) {
	if (res.code !== 0)
		throw new ShipError(`${what} failed (exit ${res.code})`, {
			hint: (res.stderr || res.stdout).trim().split('\n').slice(-6).join('\n'),
		});
	const published = salvageJSON(res.stdout);
	return /** @type {UpdateEntry[]} */ (Array.isArray(published) ? published : published ? [published] : []);
}

/**
 * What the phones will actually ask for. A published update that the channel
 * does not serve is the other way this goes wrong quietly: a branch mapped
 * somewhere else, or a runtime version no installed binary reports. Protocol 1
 * answers in `multipart/mixed`; the manifest is the first JSON object up to the
 * next boundary, and a protocol 0 bare-JSON response reads unchanged.
 * @param {string} url
 * @param {string} platform
 * @param {string} runtimeVersion
 * @param {string} branch
 * @returns {Promise<JsonObject>}
 */
async function servedManifest(url, platform, runtimeVersion, branch) {
	const res = await fetch(url, {
		headers: {
			'expo-platform': platform,
			'expo-runtime-version': runtimeVersion,
			'expo-channel-name': branch,
			'expo-protocol-version': '1',
			'expo-api-version': '1',
			'expo-expect-signature': 'false',
		},
	});
	const text = await res.text();
	if (!res.ok)
		throw new ShipError(`the update server answered ${res.status} for the ${platform} manifest`, {
			hint: text.slice(0, 300),
		});
	const start = text.indexOf('{');
	if (start === -1) throw new ShipError('the update server answered with no manifest at all');
	const boundary = text.indexOf('\n---', start);
	const body = boundary === -1 ? text.slice(start) : text.slice(start, boundary);
	try {
		return JSON.parse(body.trim());
	} catch (err) {
		throw new ShipError(`the update server answered with something that is not a manifest: ${/** @type {Error} */ (err).message}`);
	}
}

/** Exit 137 is 128 + SIGKILL: on a build host that is the kernel's OOM killer. */
const OOM_EXIT = 137;
/** Workers for the one automatic retry after an out-of-memory export. */
const LOW_MEMORY_WORKERS = 2;

/**
 * `--max-workers` or `ota.maxWorkers`, as a positive integer, or null for Metro's default.
 * @param {unknown} value
 * @returns {number|null}
 */
function maxWorkersOf(value) {
	if (value == null || value === false) return null;
	const n = Number(value);
	if (!Number.isInteger(n) || n < 1)
		throw new ShipError(`ota: --max-workers must be a whole number of at least 1, not "${value}"`);
	return n;
}

/**
 * One `expo export`. Exit 137 retries once at LOW_MEMORY_WORKERS when the
 * operator set no worker count: Metro starts one worker per core, and on a
 * small VM (8 GB WSL, 12 cores) that alone is what the kernel kills.
 * @param {{app: string, platform: string, maxWorkers: number|null}} opts
 */
async function exportBundle({ app, platform, maxWorkers }) {
	const verbose = isVerbose();
	const attempt = async (/** @type {number|null} */ workers) => {
		await rm(join(app, 'dist'), { recursive: true, force: true });
		const args = ['--yes', 'expo', 'export', '--platform', platform, '--clear'];
		if (workers) args.push('--max-workers', String(workers));
		return execRun('npx', args, { cwd: app, inherit: verbose, capture: !verbose, allowFail: true });
	};
	let exported = await attempt(maxWorkers);
	let workers = maxWorkers;
	if (exported.code === OOM_EXIT && maxWorkers == null) {
		warn(`expo export ran out of memory for ${platform} (exit 137, killed) — retrying with --max-workers ${LOW_MEMORY_WORKERS}`);
		workers = LOW_MEMORY_WORKERS;
		exported = await attempt(workers);
		if (exported.code === 0)
			note(`set ${c.cyan(`"ota": {"maxWorkers": ${LOW_MEMORY_WORKERS}}`)} in ship.config.json to skip the failed first try`);
	}
	if (exported.code === OOM_EXIT)
		throw new ShipError(
			// Always a count here: a set one, or the retry's.
			`expo export ran out of memory for ${platform} (exit 137 — the OS killed it at --max-workers ${workers})`,
			{ hint: 'free memory (close other builds, raise the VM limit), or lower the count: `ship ota --max-workers 1`' },
		);
	if (exported.code !== 0)
		throw new ShipError(`expo export failed for ${platform} (exit ${exported.code})`, {
			hint: (exported.stderr || exported.stdout).trim().split('\n').slice(-20).join('\n'),
		});
}

/**
 * The export-and-verify loop: rebuild per platform and prove the secrets landed in the bytes.
 * @param {{app: string, platforms: string[], required: string[], publicKeys: string[], maxWorkers: number|null}} opts
 */
async function exportAndVerify({ app, platforms, required, publicKeys, maxWorkers }) {
	for (const platform of platforms) {
		// `--clear` is load-bearing, not hygiene. EXPO_PUBLIC_* values are inlined
		// by the transformer and Metro caches per file, not per environment, so an
		// earlier export without the EAS environment would otherwise hand this
		// gate a bundle whose keys were compiled out yesterday.
		// Captured unless --verbose: the export lists every asset it copied,
		// hundreds of lines that bury the one line saying what is now served.
		step(`expo export ${c.dim(`(${platform}${maxWorkers ? `, ${maxWorkers} workers` : ''})`)}`);
		await exportBundle({ app, platform, maxWorkers });
		const bundleDir = join(app, 'dist', '_expo', 'static', 'js', platform);
		let bundles;
		try {
			bundles = (await readdir(bundleDir)).filter((n) => n.endsWith('.hbc') || n.endsWith('.js'));
		} catch {
			throw new ShipError(`no ${platform} bundle under ${bundleDir} — expo export produced nothing to verify`);
		}
		if (bundles.length !== 1)
			throw new ShipError(`expected exactly one ${platform} bundle in ${bundleDir}, found ${bundles.length}`);
		const bundlePath = join(bundleDir, bundles[0]);
		const text = await readFile(bundlePath, 'latin1');
		const digest = createHash('md5').update(text).digest('hex');

		// The value, not the variable name: `process.env.X` is compiled away, so
		// the only proof that inlining happened is the secret itself in the bytes.
		const absent = required.filter((key) => !text.includes(/** @type {string} */ (process.env[key])));
		if (absent.length)
			throw new ShipError(`${absent.join(', ')} did not reach the ${platform} bundle — this is the crash, refusing to publish`);
		const unverified = publicKeys.filter((k) => !required.includes(k) && !text.includes(/** @type {string} */ (process.env[k])));
		good(`${platform}: ${basename(bundlePath)} verified (md5 ${digest})`);
		if (unverified.length) note(`${unverified.join(', ')} defined but not inlined — fine if they are optional`);
	}
}

/**
 * Prove the branch actually serves what `eas update` just published.
 * @param {{cfg: Config, platforms: string[], entries: UpdateEntry[], branch: string, version: string}} opts
 * @returns {Promise<{platform: string, update: UpdateEntry & {id: string}}[]>} the update each platform now serves
 */
async function verifyServed({ cfg, platforms, entries, branch, version }) {
	const updatesUrl = /** @type {{url?: string}|undefined} */ ((await readExpoConfig(cfg))?.updates)?.url;
	/** @type {{platform: string, update: UpdateEntry & {id: string}}[]} */
	const served = [];
	for (const platform of platforms) {
		const update = entries.find((e) => e?.platform === platform) ?? entries[0];
		if (!update?.id) throw new ShipError(`eas update published nothing identifiable for ${platform}`);
		served.push({ platform, update: /** @type {UpdateEntry & {id: string}} */ (update) });
		if (!updatesUrl) {
			note(`no expo.updates.url in app.json — cannot verify what ${branch} serves`);
			continue;
		}
		const manifest = await servedManifest(updatesUrl, platform, version, branch);
		if (manifest?.id !== update.id)
			throw new ShipError(
				`${branch} serves ${manifest?.id ?? 'no update'} for ${platform}, not the ${update.id} just published — check the channel's branch mapping`,
			);
		good(`${platform}: ${branch} serves update ${update.id}`);
	}
	return served;
}

/**
 * Log rows for what the branch now serves, one per platform.
 * @param {{platform: string, update: UpdateEntry & {id: string}}[]} served
 * @param {{branch: string, environment: string, version: string, commit: string|null, dirty: boolean, message: string, rollbackOf?: string}} meta
 * @returns {OtaLogEntry[]}
 */
function logRows(served, { branch, environment, version, commit, dirty, message, rollbackOf }) {
	const at = new Date().toISOString();
	return served.map(({ platform, update }) => ({
		updateId: update.id,
		group: update.group ?? null,
		platform,
		branch,
		environment,
		runtime: version,
		commit,
		dirty,
		message,
		at,
		...(rollbackOf ? { rollbackOf } : {}),
	}));
}

/**
 * The inner half: runs under `eas env:exec <environment>`, so process.env is
 * exactly what the published bundle will be built with. Every check here is
 * the difference between the 2026-08-25 incident and its absence.
 * @param {{cfg: Config, flags: Flags, version: string}} opts
 */
async function publishInner({ cfg, flags, version }) {
	const app = cfg.paths.app;
	const branch = String(flags.branch ?? cfg.eas.channel);
	const environment = String(flags.environment ?? cfg.eas.environment ?? 'production');
	const scope = String(flags.platforms ?? 'ios');
	const platforms = scope === 'all' ? ['ios', 'android'] : scope.split(',').filter(Boolean);
	const message = flags['message-b64'] ? Buffer.from(String(flags['message-b64']), 'base64').toString('utf8') : '';
	if (!message.trim()) throw new ShipError('ota inner: no message to publish');

	const required = cfg.ota?.requiredEnv ?? [];
	const missingEnv = required.filter((key) => !process.env[key]);
	if (missingEnv.length)
		throw new ShipError(
			`${missingEnv.join(', ')} absent from the ${environment} environment — the bundle would ship without it`,
			{ hint: 'create them with `eas env:create`, or adjust ota.requiredEnv in ship.config.json' },
		);

	const publicKeys = Object.keys(process.env).filter((k) => k.startsWith('EXPO_PUBLIC_'));
	if (!publicKeys.length)
		warn(`the ${environment} environment defines no EXPO_PUBLIC_* values — if this app needs any, the bundle will not have them`);

	const maxWorkers = maxWorkersOf(flags['max-workers'] ?? cfg.ota?.maxWorkers);
	await exportAndVerify({ app, platforms, required, publicKeys, maxWorkers });

	step(`eas update ${c.dim(`(${scope})`)}`);
	const res = await eas(
		[
			'update',
			'--branch',
			branch,
			'--platform',
			scope,
			'--environment',
			environment,
			'--message',
			message,
			'--json',
			'--non-interactive',
		],
		// allowFail, because the refusal below names the branch and prints eas's
		// own last lines; run()'s generic "exited N" would replace it.
		{ cwd: app, inherit: false, capture: true, allowFail: true },
	);
	const entries = publishedEntries(res, 'eas update');

	const served = await verifyServed({ cfg, platforms, entries, branch, version });
	const commit = flags.commit && flags.commit !== true ? String(flags.commit) : null;
	await appendOtaLog(cfg, logRows(served, { branch, environment, version, commit, dirty: !!flags.dirty, message }));
	return 0;
}

/**
 * The update phones on `branch` are served right now, and the commit it was
 * built from. The log alone is not enough: an update published with plain
 * `eas update` never reaches `.asc/ota-log.json`, and "changed since the last
 * logged update" then lists work that is already live. The served manifest's
 * id finds the log row; failing that, its `metadata.updateGroup` is asked of
 * eas, which records the commit of every update. Null when the server cannot
 * be read — the caller falls back to the log.
 * @param {{cfg: Config, branch: string, version: string, log: OtaLogEntry[]}} opts
 * @returns {Promise<{id: string, commit: string|null, at: string|null, logged: boolean}|null>}
 */
async function servedBase({ cfg, branch, version, log }) {
	const expo = await readExpoConfig(cfg);
	const url = /** @type {{url?: string}|undefined} */ (expo?.updates)?.url;
	if (!url) return null;
	const platform = Array.isArray(expo?.platforms) && expo.platforms.length ? String(expo.platforms[0]) : 'ios';
	let manifest;
	try {
		manifest = await servedManifest(url, platform, version, branch);
	} catch {
		return null;
	}
	const id = typeof manifest?.id === 'string' ? manifest.id : null;
	if (!id) return null;
	const row = log.find((e) => e.updateId === id);
	if (row) return { id, commit: row.commit, at: row.at, logged: true };
	const metadata = /** @type {{updateGroup?: string}|undefined} */ (manifest.metadata);
	const createdAt = typeof manifest.createdAt === 'string' ? manifest.createdAt : null;
	let commit = null;
	if (metadata?.updateGroup) {
		const res = await eas(['update:view', metadata.updateGroup, '--json', '--non-interactive'], {
			cwd: cfg.paths.app,
			inherit: false,
			capture: true,
			allowFail: true,
		});
		const entries = res.code === 0 ? salvageJSON(res.stdout) : null;
		const list = /** @type {{id?: string, platform?: string, gitCommitHash?: string|null}[]} */ (Array.isArray(entries) ? entries : []);
		const hit = list.find((e) => e?.id === id) ?? list.find((e) => e?.platform === platform) ?? list[0];
		commit = typeof hit?.gitCommitHash === 'string' && hit.gitCommitHash ? hit.gitCommitHash.replace(/\*$/, '') : null;
	}
	return { id, commit, at: createdAt, logged: false };
}

/**
 * The commit line, what the branch serves and what changed since, and what is uncommitted.
 * @param {{cfg: Config, tree: GitState|null, branch: string, version: string}} opts
 */
async function reportTree({ cfg, tree, branch, version }) {
	if (!tree) {
		note('not a git work tree — nothing will record which code this update was built from');
		return;
	}
	const ignore = cfg.ota?.ignorePaths ?? [];
	info(`commit ${c.cyan(tree.sha ? tree.sha.slice(0, 7) : 'none yet')}`);
	const log = await readOtaLog(cfg);
	const last = log.filter((e) => e.branch === branch).at(-1);
	const served = await servedBase({ cfg, branch, version, log });
	/** @type {{commit: string|null}|undefined} */
	let base;
	if (served) {
		const from = served.commit ? served.commit.slice(0, 7) : 'an unrecorded commit';
		const when = served.at ? ` (${served.at.slice(0, 10)})` : '';
		info(`${branch} serves ${c.cyan(served.id)} from ${from}${when}`);
		if (!served.logged)
			warn(`${served.id} is not in .asc/ota-log.json — published outside \`ship ota\`; comparing against what is served, not the log`);
		base = served;
	} else if (last) {
		const from = last.commit ? last.commit.slice(0, 7) : 'an unrecorded commit';
		note(`could not read what ${branch} serves — comparing against the log`);
		info(`last logged update on ${branch}: ${c.cyan(last.updateId)} from ${from} (${last.at.slice(0, 10)})`);
		base = last;
	}
	if (base?.commit && tree.sha) {
		const stat = await diffStatSince(cfg.paths.app, base.commit, ignore);
		if (stat === null) note(`${base.commit.slice(0, 7)} is not in this clone — cannot list what changed since`);
		else if (!stat) note('no committed changes under the app dir since that update');
		else process.stdout.write(`${c.dim('  changed since that update:')}\n${stat.replace(/^/gm, '    ')}\n`);
	}
	const list = (/** @type {string[]} */ paths) =>
		paths.slice(0, 12).join(', ') + (paths.length > 12 ? `, … ${paths.length - 12} more` : '');
	if (tree.dirty.length) warn(`${tree.dirty.length} uncommitted change(s) would ship: ${list(tree.dirty)}`);
	if (tree.untracked.length)
		warn(`${tree.untracked.length} untracked path(s) under the app dir — bundled if anything imports them: ${list(tree.untracked)}`);
}

/**
 * The single line that says what happened, read back from the log the inner
 * half wrote — the outer half never sees eas's JSON itself.
 * @param {OtaLogEntry[]} rows
 */
function summarise(rows) {
	for (const r of rows)
		process.stdout.write(
			`\n${c.green(c.bold(r.rollbackOf ? '  ROLLED BACK  ' : '  PUBLISHED  '))} ${r.updateId} · ${r.platform} · ${r.branch} · runtime ${r.runtime} · ${r.commit ? r.commit.slice(0, 7) : 'no commit'}${r.dirty ? '+dirty' : ''}\n`,
		);
}

/**
 * `ota.after`: a reminder printed, or a command run, once an update is served.
 * A failing command is a warning: the update is already live.
 * @param {Config} cfg
 * @param {OtaLogEntry[]} rows
 */
async function runAfter(cfg, rows) {
	const after = cfg.ota?.after;
	if (!after || !rows.length) return;
	if (typeof after === 'string') {
		process.stdout.write(`\n${c.yellow(c.bold('  NEXT  '))} ${after}\n`);
		return;
	}
	const [row] = rows;
	step(`ota.after ${c.dim(after.run)}`);
	const res = await execRun('bash', ['-c', after.run], {
		cwd: cfg.root,
		env: { SHIP_OTA_ID: row.updateId, SHIP_OTA_GROUP: row.group ?? '', SHIP_OTA_COMMIT: row.commit ?? '', SHIP_OTA_BRANCH: row.branch },
		inherit: true,
		allowFail: true,
	});
	if (res.code !== 0) warn(`ota.after exited ${res.code} — the update is live regardless`);
}

/**
 * Which update group `--rollback` republishes, and the log row it came from.
 * `previous` is the newest logged group on the branch that is not the current one.
 * @param {OtaLogEntry[]} log
 * @param {string} branch
 * @param {string} target
 * @returns {{group: string, row: OtaLogEntry|undefined}}
 */
function rollbackTarget(log, branch, target) {
	if (target !== 'previous') {
		const row = log.find((e) => e.updateId === target || e.group === target);
		if (row && !row.group)
			throw new ShipError(`${target} is logged without an update group — eas republishes groups`, {
				hint: 'find the group id with `eas update:list --branch ' + branch + '` and pass that',
			});
		return { group: row?.group ?? target, row };
	}
	const rows = log.filter((e) => e.branch === branch && e.group);
	const current = rows.at(-1)?.group;
	const row = rows.filter((e) => e.group !== current).at(-1);
	if (!row)
		throw new ShipError(`no earlier update on ${branch} in .asc/ota-log.json to roll back to`, {
			hint: 'pass the update group id instead: `ship ota --rollback <group>` (see `eas update:list`)',
		});
	return { group: /** @type {string} */ (row.group), row };
}

/**
 * `--rollback`: republish an earlier update group onto the branch, then check
 * the branch serves it — the same proof a publish gets. No export and no
 * environment: republishing reuses the old bundle as built.
 * @param {{cfg: Config, flags: Flags, version: string, branch: string, environment: string}} opts
 */
async function rollback({ cfg, flags, version, branch, environment }) {
	const target = flags.rollback === true ? 'previous' : String(flags.rollback);
	heading(`ota rollback ${cfg.name} ${version}`);
	const { group, row } = rollbackTarget(await readOtaLog(cfg), branch, target);
	if (row && row.runtime !== version)
		throw new ShipError(`${row.updateId} was built for runtime ${row.runtime}; ${version} binaries would never load it`, {
			hint: 'roll back to an update published for this runtime',
		});
	const short = row?.commit ? ` (${row.commit.slice(0, 7)})` : '';
	const message = `rollback to ${row?.updateId ?? group}${short}`;
	info(`branch ${c.cyan(branch)} · republishing group ${c.cyan(group)}${short}`);

	const platforms = (await readExpoConfig(cfg))?.platforms;
	const list = Array.isArray(platforms) && platforms.length ? platforms.map(String) : ['ios', 'android'];
	step('eas update:republish');
	const res = await eas(
		['update:republish', '--group', group, '--destination-branch', branch, '--platform', list.length === 1 ? list[0] : 'all', '--message', message, '--json', '--non-interactive'],
		{ cwd: cfg.paths.app, inherit: false, capture: true, allowFail: true, mutating: true },
	);
	if (res.skipped) {
		note('dry run — nothing republished');
		return 0;
	}
	const entries = publishedEntries(res, 'eas update:republish');
	const served = await verifyServed({ cfg, platforms: list, entries, branch, version });
	const rows = logRows(served, { branch, environment, version, commit: row?.commit ?? null, dirty: false, message, rollbackOf: group });
	await appendOtaLog(cfg, rows);
	summarise(rows);
	await runAfter(cfg, rows);
	return 0;
}

/**
 * The native-graph verdict, and the drift table when there is one.
 * @param {Verdict} verdict
 */
function printVerdict(verdict) {
	if (verdict.safe) {
		process.stdout.write(`\n${c.green(c.bold('  OTA SAFE  '))} ${verdict.reason}\n\n`);
		if (verdict.lock) note(`baseline: ${verdict.lock.version} built ${verdict.lock.builtAt}`);
	} else {
		process.stdout.write(`\n${c.red(c.bold('  OTA UNSAFE  '))} ${c.red(verdict.reason)}\n\n`);
		const rows = driftRows(verdict);
		if (rows.length) {
			table(rows, [
				// KIND_COLOUR carries every member of DriftRow['kind'] — driftRows()
				// never produces a fifth kind — so there is no default to fall back to.
				{ header: 'CHANGE', get: (r) => KIND_COLOUR[r.kind](r.kind) },
				{ header: 'NAME', get: (r) => r.name },
				{ header: 'DETAIL', get: (r) => r.detail },
			]);
			process.stdout.write('\n');
		}
		note('a JS bundle built from this tree references native code the installed binary does not have');
	}
}

/**
 * The two refusals that stand between `--check` and a publish: native drift
 * without `--force`, uncommitted changes without `--allow-dirty`.
 * @param {{verdict: Verdict, force: boolean, tree: GitState|null, flags: Flags}} opts
 * @returns {boolean} whether uncommitted changes are being published
 */
function refuseUnsafe({ verdict, force, tree, flags }) {
	if (!verdict.safe) {
		if (!force)
			throw new ShipError('ota refused: native graph drifted since the last build', {
				hint: 'run `ship build` to ship a new binary — or `ship ota --force` if you accept crashing every installed client',
			});
		// Loud, red, and above the eas invocation so it is the last thing read
		// before the update goes out. --force exists for the rare case where the
		// operator knows the drift is cosmetic; it is not a way to skip thinking.
		warn(c.red(c.bold('--force: publishing an OTA over a CHANGED NATIVE GRAPH')));
		warn(c.red('every client running the previous binary may crash on launch and cannot self-recover'));
	}

	const dirty = !!tree?.dirty.length;
	if (dirty) {
		if (!flags['allow-dirty'])
			throw new ShipError('ota refused: uncommitted changes under the app dir would ship', {
				hint: 'commit them so the update maps to a commit — or `ship ota --allow-dirty` to publish them anyway (logged as dirty)',
			});
		warn(c.red(c.bold('--allow-dirty: publishing uncommitted changes — no commit holds this code')));
	}
	return dirty;
}

/**
 * The eas message: the operator's text plus the short sha.
 * @param {Flags} flags
 * @param {GitState|null} tree
 * @param {boolean} dirty
 * @returns {string}
 */
function publishMessage(flags, tree, dirty) {
	let message = flags.message == null ? '' : String(flags.message);
	if (!message.trim())
		throw new ShipError('ota: --message is required', {
			hint: 'eas update messages are the only changelog a rolled-back OTA leaves behind — `ship ota --message "fix paywall copy"`',
		});
	// The short sha in the message is what `eas update:list` shows; the full
	// one goes to the log. Not appended twice when the operator typed it already.
	const short = tree?.sha?.slice(0, 7);
	if (short && !message.includes(short)) message = `${message} (${short}${dirty ? '+dirty' : ''})`;
	return message;
}

/** @param {import('../lib/util.mjs').SubCtx} ctx */
export async function run({ args, flags }) {
	if (args.length)
		throw new ShipError(`ota: unexpected argument "${args[0]}"`, {
			hint: 'ship ota has no subcommands — see `ship ota --help`',
		});

	const cfg = await loadConfig();
	const version = await resolveVersion(cfg, /** @type {string|undefined} */ (flags.version));

	if (flags.inner) return publishInner({ cfg, flags, version });

	const branch = String(flags.branch ?? cfg.eas.channel);
	const environment = String(flags.environment ?? cfg.eas.environment ?? 'production');
	const check = !!flags.check;
	const force = !!flags.force;

	if (flags.rollback) return rollback({ cfg, flags, version, branch, environment });

	heading(`ota ${cfg.name} ${version}`);
	info(`branch ${c.cyan(branch)} · environment ${c.cyan(environment)} · comparing working tree against the last native build`);

	const verdict = await otaSafety(cfg, version);

	printVerdict(verdict);

	const tree = await gitState(cfg.paths.app, cfg.ota?.ignorePaths ?? []);
	await reportTree({ cfg, tree, branch, version });

	if (check) {
		note(verdict.safe ? '`--check` only — nothing published' : 'run `ship build` to cut a new binary and reset the baseline');
		return verdict.safe ? 0 : 1;
	}

	const dirty = refuseUnsafe({ verdict, force, tree, flags });

	const message = publishMessage(flags, tree, dirty);
	// Validated here so a typo refuses before eas env:exec spends a minute.
	const maxWorkers = maxWorkersOf(flags['max-workers'] ?? cfg.ota?.maxWorkers);

	// Scoped to the platforms the app actually declares. `eas update` with no
	// --platform exports "all", and its export step reads the Expo config per
	// platform: an iOS-only app (expo.platforms: ["ios"], no expo.android) fails
	// the whole publish on "Platform android is not configured to use the Metro
	// bundler", having already built the bundle it was asked for. Nothing about
	// that is a decision for the operator to make on the command line, so it is
	// read rather than flagged.
	const platforms = (await readExpoConfig(cfg))?.platforms;
	const scope = Array.isArray(platforms) && platforms.length ? platforms.join(',') : 'all';

	// Re-exec inside the EAS environment. `eas env:exec` is the only way to hold
	// those values in the process that exports the bundle, and it takes a bash
	// string — hence the base64 message. If the environment does not exist the
	// publish aborts here; a bundle from the wrong environment is the incident.
	const shipEntry = fileURLToPath(new URL('../../bin/ship', import.meta.url));
	const innerFlags = [
		'--inner',
		'--branch',
		branch,
		'--environment',
		environment,
		'--version',
		version,
		'--platforms',
		scope,
		'--message-b64',
		Buffer.from(message, 'utf8').toString('base64'),
		...(tree?.sha ? ['--commit', tree.sha] : []),
		...(dirty ? ['--dirty'] : []),
		...(maxWorkers ? ['--max-workers', String(maxWorkers)] : []),
	];
	const logged = (await readOtaLog(cfg)).length;
	step(`eas env:exec ${environment}`);
	const res = await eas(['env:exec', environment, `node ${shipEntry} ota ${innerFlags.join(' ')}`, '--non-interactive'], {
		cwd: cfg.paths.app,
		mutating: true,
		// The inner half has already printed why it refused; allowFail keeps that
		// reason as the last thing on screen instead of run()'s generic exit line.
		allowFail: true,
		// Piped rather than inherited, only so eas-cli's upgrade banner can be
		// dropped; SHIP_COLOR keeps the inner half's colours on a terminal.
		inherit: false,
		capture: false,
		drop: EAS_UPGRADE_BANNER,
		env: process.stdout.isTTY ? { SHIP_COLOR: '1' } : {},
	});

	if (res.skipped) {
		note('dry run — no update published, baseline untouched');
		return 0;
	}
	if (res.code !== 0)
		throw new ShipError(`ota publish failed inside the ${environment} environment (exit ${res.code})`, {
			hint: 'the refusal reason is printed above; the baseline in .asc/native-lock.json is unchanged',
		});
	const rows = (await readOtaLog(cfg)).slice(logged);
	summarise(rows);
	await runAfter(cfg, rows);
	return 0;
}
