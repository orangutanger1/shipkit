// Upload the binary, wait for Apple to finish chewing on it, then submit for review.
//
// The waiting is the whole point. `eas submit` returns as soon as Apple accepts
// the upload, but a build in PROCESSING cannot be attached to a version, so a
// review submission fired immediately afterwards fails with an error that reads
// like a permissions problem. Polling until VALID turns that into a wait.
// The validate gate before submission is the second half: `asc validate` runs
// the same checks review does and hands back an ordered remediation plan, which
// is strictly cheaper than a rejection three days later.
import { loadConfig, readExpoConfig, requireAppId, resolveVersion } from '../config.mjs';
import { asc, ascMutate, eas, isDryRun } from '../exec.mjs';
import { ShipError, c, good, heading, info, note, step, table, warn } from '../log.mjs';
import { attachBuild, ensureVersion } from '../lib/asc-version.mjs';
import { strOf } from '../lib/util.mjs';

/** @typedef {import('../config.mjs').Config} Config */
/** @typedef {import('../lib/util.mjs').Flags} Flags */
/** @typedef {import('../lib/util.mjs').SubCtx} SubCtx */

export const help = `
${c.bold('ship submit')} ${c.dim('— upload the latest build and submit it for App Review (or stop at TestFlight)')}

${c.dim('usage:')} ship submit [flags]

  1. ${c.cyan('eas submit')} uploads the latest iOS build to App Store Connect
  2. polls ${c.cyan('asc builds list')} until Apple finishes processing it
  3. finds the App Store version (creating it if missing) and attaches the build
  4. ${c.cyan('asc validate')} runs review's own checks and prints the remediation plan
  5. ${c.cyan('asc review submit')} submits the version

  With ${c.cyan('--testflight')} it stops after step 2: the build is on TestFlight, no
  App Store version is created or touched, nothing goes to review.

${c.bold('Flags')}
  ${c.cyan('--version <v>')}     version to submit      ${c.dim('(default: app.json expo.version)')}
  ${c.cyan('--profile <name>')}  EAS submit profile     ${c.dim('(default: eas.profile from ship.config.json)')}
  ${c.cyan('--testflight')}      upload and wait for processing only — no version, no review
  ${c.cyan('--skip-upload')}     the build is already in ASC — start at the poll
  ${c.cyan('--timeout <s>')}     seconds to wait for processing ${c.dim('(default: 900)')}
  ${c.cyan('--force')}           submit even though validate reported problems
  ${c.cyan('--json')}            machine-readable summary
  ${c.cyan('--dry-run')}         narrate every mutating step, perform none

${c.bold('Notes')}
  ${c.dim('Apple processing is routinely 5-15 minutes; --timeout exists for the bad days.')}
  ${c.dim('--force submits a version validate already told you will be rejected.')}
`;

const POLL_MS = Number(process.env.SHIP_SUBMIT_POLL_MS) || 30_000;
/** @type {(ms: number) => Promise<void>} */
const sleep = (ms) => new Promise((r) => setTimeout(() => r(undefined), ms));

/** asc payloads arrive as `{data:[...]}`, a bare array, or `{builds:[...]}` depending on subcommand. */
/** @param {any} payload @returns {any[]} */
function listOf(payload) {
	if (!payload) return [];
	if (Array.isArray(payload)) return payload;
	for (const key of ['data', 'builds', 'items', 'results']) {
		if (Array.isArray(payload[key])) return payload[key];
	}
	return [];
}

/** @type {(row: any) => Record<string, any>} */
const attrs = (row) => row?.attributes ?? row;
/** @type {(b: any) => string} */
const buildLabel = (b) => {
	const a = attrs(b);
	return `${a.version ?? a.buildNumber ?? '?'} (${a.uploadedDate ?? a.expirationDate ?? 'no date'})`;
};

/**
 * Wait for the build we just uploaded to reach VALID.
 * Returns the build row so the caller can hand its id to `asc review submit`.
 *
 * `buildNumber` is the one from app.json, which `ship build` (via EAS
 * autoIncrement) wrote before uploading. It matters because a fresh upload
 * takes Apple a few minutes to even list: polling "the newest build" in that
 * window finds the previous VALID one and submits it instead — which is how
 * 1.2.1 went to review on build 30 with build 32 still processing. With the
 * number pinned, a build that is not listed yet is "not yet", not "done".
 */
/**
 * @param {string} appId
 * @param {number} timeoutSec
 * @param {string|null} buildNumber
 * @returns {Promise<any>}
 */
async function waitForProcessing(appId, timeoutSec, buildNumber) {
	const deadline = Date.now() + timeoutSec * 1000;
	let last = 'unknown';
	let attempt = 0;

	for (;;) {
		attempt += 1;
		const payload = await asc(['builds', 'list', '--app', appId, '--limit', '5'], {
			fallback: null,
			allowFail: true,
		});
		const builds = listOf(payload);
		const newest = buildNumber
			? builds.find((b) => String(attrs(b).version ?? attrs(b).buildNumber ?? '') === buildNumber)
			: builds[0];

		if (!newest) {
			last = buildNumber ? `build ${buildNumber} not listed yet` : 'no builds returned';
		} else {
			last = String(attrs(newest).processingState ?? 'unknown');
			if (last === 'VALID') {
				good(`build ${buildLabel(newest)} processed`);
				return newest;
			}
			if (last === 'FAILED' || last === 'INVALID')
				throw new ShipError(`build processing ${last.toLowerCase()} for ${buildLabel(newest)}`, {
					hint: 'Apple emails the reason — usually a missing entitlement or an invalid Info.plist key. Fix it and re-run `ship build`.',
				});
		}

		const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
		info(`poll ${attempt}: ${c.yellow(last)} ${c.dim(`(${left}s of budget left)`)}`);
		if (Date.now() + POLL_MS > deadline)
			throw new ShipError(`timed out after ${timeoutSec}s waiting for processing; last state was ${last}`, {
				hint: 'Apple is slow, not stuck — re-run `ship submit --skip-upload` to resume polling the same build',
			});
		await sleep(POLL_MS);
	}
}

/**
 * `asc validate` reports
 *   { summary:{errors,warnings,infos,blocking}, checks:[{id,severity,message,remediation,field}],
 *     remediation:{totalActionable, steps:[{order,blocking,severity,checkId,message,remediation,field}]} }
 * `blocking` is the number that matters: a non-blocking error (e.g. an advisory
 * privacy check) should not stop a submission that Apple would accept.
 */
/** @param {any} payload */
function readValidation(payload) {
	const problems = listOf(payload?.checks).map((row) => ({
		level: String(row?.severity ?? 'info').toLowerCase(),
		id: row?.id ?? row?.checkId ?? '',
		text: String(row?.message ?? '').trim(),
	}));

	const plan = listOf(payload?.remediation?.steps)
		.slice()
		.sort((/** @type {any} */ a, /** @type {any} */ b) => (a.order ?? 0) - (b.order ?? 0))
		.map((s) => ({
			order: s.order,
			blocking: !!s.blocking,
			text: [s.message, s.remediation].filter(Boolean).join(` ${c.dim('→')} `),
		}));

	const summary = payload?.summary ?? {};
	const blocking = Number(summary.blocking ?? summary.errors ?? problems.filter((p) => p.level === 'error').length);
	return { clean: blocking === 0, blocking, summary, problems, plan };
}

/** @type {Record<string, () => string>} */
const LEVEL_MARK = { error: () => c.red('✗'), warning: () => c.yellow('!'), info: () => c.dim('·') };

/**
 * What each step records for `--json`. `validated` and `buildId` start null
 * rather than false: "we never got that far" is a different answer from "it
 * failed", and a resumed run has to be able to say which.
 * @typedef {{app: string, version: string, uploaded: boolean, buildId: string|null, validated: boolean|null, submitted: boolean, testflight: boolean, dryRun: boolean}} SubmitSummary
 */

/** @param {{cfg: Config, profile: string, summary: SubmitSummary}} ctx @returns {Promise<void>} */
async function uploadBinary({ cfg, profile, summary }) {
	const up = await eas(['submit', '--platform', 'ios', '--profile', profile, '--latest', '--non-interactive'], {
		cwd: cfg.paths.app,
		mutating: true,
		// allowFail so the refusal below — which names the usual cause — is what
		// the operator reads, rather than run()'s generic exit line.
		allowFail: true,
	});
	if (up.skipped) note('dry run — nothing uploaded');
	else if (up.code !== 0)
		throw new ShipError(`eas submit failed (exit ${up.code})`, {
			hint: 'the usual cause is an expired App Store Connect API key in the EAS submit profile',
		});
	else {
		summary.uploaded = true;
		good('binary uploaded to App Store Connect');
	}
}

/** @param {{appId: string, version: string, force: boolean, summary: SubmitSummary}} ctx @returns {Promise<void>} */
async function readinessStep({ appId, version, force, summary }) {
	const validation = await asc(['validate', '--app', appId, '--version', version], {
		fallback: null,
		allowFail: true,
	});
	if (!validation) {
		warn('asc validate returned nothing — treating readiness as unknown');
		if (!force)
			throw new ShipError('cannot confirm the version is submittable', {
				hint: 'run `asc validate --app ' + appId + ' --version ' + version + '` by hand, or pass --force',
			});
		return;
	}
	const { clean, problems, plan } = readValidation(validation);
	summary.validated = clean;
	if (problems.length)
		table(problems, [
			{ header: '', get: (p) => (LEVEL_MARK[p.level] ?? LEVEL_MARK.info)() },
			{ header: 'FINDING', get: (p) => p.text },
		]);
	if (plan.length) {
		process.stdout.write(`\n${c.bold('  remediation plan')}\n`);
		plan.forEach((s, i) => note(`${i + 1}. ${s.blocking ? `${c.red('blocking')} ` : ''}${s.text}`));
		process.stdout.write('\n');
	}
	if (clean) good('validate is clean — the version is submittable');
	else if (force) warn(c.red('--force: submitting a version validate says will be rejected'));
	else
		throw new ShipError('validate reported problems — not submitting', {
			hint: 'work the remediation plan above, then re-run `ship submit --skip-upload`',
		});
}

/**
 * `buildId` is non-null outside a dry run: attachBuild refused a missing one.
 * @param {{cfg: Config, appId: string, version: string, buildId: string|null, dry: boolean, summary: SubmitSummary}} ctx
 * @returns {Promise<void>}
 */
async function submitForReview({ cfg, appId, version, buildId, dry, summary }) {
	if (dry || !buildId) {
		note(`dry run — would run \`asc review submit --app ${appId} --version ${version} --build <id> --confirm\``);
		return;
	}
	const res = await ascMutate(['review', 'submit', '--app', appId, '--version', version, '--build', buildId, '--confirm']);
	if (!res.ok)
		throw new ShipError(`asc review submit exited ${res.code}`, {
			hint: (res.stderr || 'no stderr').split('\n').slice(-6).join('\n') +
				`\ncheck \`asc submit status --app ${appId}\` — the submission may still have gone through`,
		});
	summary.submitted = true;
	good(`${cfg.name} ${version} submitted for review (build ${buildId})`);
}

/**
 * The end of a `--testflight` run. It stops before the App Store version on
 * purpose: a version created and a build attached is App Store state someone
 * then has to notice and undo, and "put it on TestFlight" asked for neither.
 * @param {{cfg: Config, version: string, dry: boolean, json: boolean, summary: SubmitSummary}} ctx
 * @returns {number}
 */
function stopAtTestFlight({ cfg, version, dry, json, summary }) {
	good(dry ? 'dry run — would stop here, on TestFlight' : `${cfg.name} ${version} is on TestFlight — not submitted for review`);
	note('if TestFlight shows "Missing Compliance", answer it there — or set ios.config.usesNonExemptEncryption in app.json so it never asks');
	note(`to send this build to review: ${c.cyan(`ship submit --skip-upload --version ${version}`)}`);
	if (json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
	return 0;
}

/** @param {SubCtx} ctx @returns {Promise<number>} */
export async function run({ args, flags }) {
	if (args.length)
		throw new ShipError(`submit: unexpected argument "${args[0]}"`, {
			hint: 'ship submit has no subcommands — see `ship submit --help`',
		});

	const cfg = await loadConfig();
	const version = await resolveVersion(cfg, strOf(flags.version));
	const appId = String(requireAppId(cfg));
	const profile = String(strOf(flags.profile) ?? cfg.eas.profile);
	const timeout = Number(flags.timeout ?? 900);
	const force = !!flags.force;
	const json = !!flags.json;
	const testflight = !!flags.testflight;
	const dry = isDryRun();

	if (!Number.isFinite(timeout) || timeout <= 0)
		throw new ShipError(`submit: --timeout must be a positive number of seconds (got "${flags.timeout}")`);

	if (testflight && force)
		throw new ShipError('submit: --force has nothing to override with --testflight', {
			hint: '--testflight never validates or submits; drop --force',
		});

	heading(`submit ${cfg.name} ${version}${testflight ? ' to TestFlight' : ''}`);
	info(`app ${c.cyan(appId)} · profile ${c.cyan(profile)} · processing budget ${c.cyan(`${timeout}s`)}`);

	/** @type {SubmitSummary} */
	const summary = { app: appId, version, uploaded: false, buildId: null, validated: null, submitted: false, testflight, dryRun: dry };

	if (flags['skip-upload']) {
		step('eas submit');
		note('skipped — --skip-upload, expecting the build to already be in App Store Connect');
	} else {
		await uploadBinary({ cfg, profile, summary });
	}

	step('wait for Apple to finish processing');
	let build = null;
	if (dry) {
		note(`dry run — would poll \`asc builds list --app ${appId} --limit 5\` every ${POLL_MS / 1000}s until VALID`);
	} else {
		const expected = strOf(flags.build) ? null : ((await readExpoConfig(cfg))?.ios?.buildNumber ?? null);
		if (expected) info(`expecting build ${c.cyan(String(expected))} (app.json ios.buildNumber)`);
		else warn('no ios.buildNumber in app.json — will take the newest listed build, which may not be the one just uploaded');
		build = await waitForProcessing(appId, timeout, expected ? String(expected) : null);
		summary.buildId = build?.id ?? null;
	}

	if (testflight) return stopAtTestFlight({ cfg, version, dry, json, summary });

	step('attach build to version');
	const buildId = build?.id ?? (flags.build == null ? null : String(flags.build));
	const ver = await ensureVersion({ appId, version, platform: cfg.asc.platform, dry });
	await attachBuild({ appId, versionId: ver.id, buildId, version, dry });

	step('readiness check');
	await readinessStep({ appId, version, force, summary });

	step('submit for review');
	await submitForReview({ cfg, appId, version, buildId, dry, summary });

	note(`follow up with: ${c.cyan(`ship status --version ${version}`)}`);
	if (json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
	return 0;
}
