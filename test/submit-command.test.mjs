// `ship submit` end to end: upload, wait for processing, readiness, submit.
// `eas` and `asc` are fake binaries; no test ever waits a poll interval,
// because every case either resolves on the first poll or runs out of budget
// before one is due.
import assert from 'node:assert/strict';
import test from 'node:test';
import { calls, capture, fakeBins, fakeHome, inDir, repo, resetCalls, setBin } from './fixtures/cmd.mjs';

await fakeHome();
await fakeBins(['asc', 'npx']);
// Real setTimeout backs the poll loop; without this the one test that lets a
// build clear on a second poll would burn a real 30s.
process.env.SHIP_SUBMIT_POLL_MS = '5';

const { run } = await import('../src/commands/submit.mjs');
const { setDryRun } = await import('../src/exec.mjs');

const CONFIG = { name: 'Demo', bundleId: 'com.demo.app', version: '1.2.0', asc: { appId: '111' }, eas: { profile: 'production' } };

const VALID_BUILD = { data: [{ id: 'build-9', attributes: { version: '42', processingState: 'VALID', uploadedDate: '2026-09-01' } }] };
// The App Store version already exists and takes the build: the default for
// every case that is not about version creation itself.
const VERSION = [
	['versions list', { out: { data: [{ id: 'ver-1', attributes: { versionString: '1.2.0', appStoreState: 'PREPARE_FOR_SUBMISSION' } }] } }],
	['versions attach-build', { out: { data: { id: 'ver-1' } } }],
];
const CLEAN_VALIDATE = { summary: { blocking: 0, errors: 0 }, checks: [], remediation: { steps: [] } };

/** @param {{builds?: object, validate?: object, review?: object, extra?: any[]}} [opts] */
function ascOk({ builds = VALID_BUILD, validate = CLEAN_VALIDATE, review = { data: { id: 'sub-1' } }, extra = [] } = {}) {
	setBin('asc', [...extra, ...VERSION, ['builds list', { out: builds }], ['^validate', { out: validate }], ['review submit', { out: review }]]);
	setBin('npx', [['eas-cli@latest submit', { out: 'uploaded' }]]);
}

/** @param {{flags?: object, dir: string, args?: string[]}} opts */
async function submit({ flags = {}, dir, args = [] }) {
	await resetCalls();
	const { result, out } = await capture(() => inDir(dir, () => run({ args, flags })));
	return { code: result, out };
}

const submitRepo = (config = {}) => repo({ config: { ...CONFIG, ...config }, files: { 'app.json': { expo: { version: '1.2.0' } } }, prefix: 'ship-submit-' });

test('submit takes no arguments, and rejects a nonsense timeout', async () => {
	const dir = await submitRepo();
	await assert.rejects(() => submit({ dir, args: ['now'] }), /unexpected argument "now"/);
	await assert.rejects(() => submit({ dir, flags: { timeout: 'soon' } }), /--timeout must be a positive number/);
});

test('the happy path uploads, waits, validates and submits', async () => {
	ascOk();
	const dir = await submitRepo();
	const { code, out } = await submit({ dir, flags: { json: true } });
	assert.equal(code, 0);
	assert.match(out, /binary uploaded to App Store Connect/);
	assert.match(out, /build 42 \(2026-09-01\) processed/);
	assert.match(out, /validate is clean/);
	assert.match(out, /submitted for review \(build build-9\)/);

	const summary = JSON.parse(out.slice(out.lastIndexOf('{')));
	assert.deepEqual(
		{ uploaded: summary.uploaded, buildId: summary.buildId, validated: summary.validated, submitted: summary.submitted },
		{ uploaded: true, buildId: 'build-9', validated: true, submitted: true },
	);
});

test('--skip-upload resumes against a build already in App Store Connect', async () => {
	ascOk();
	const dir = await submitRepo();
	const { code, out } = await submit({ dir, flags: { 'skip-upload': true } });
	assert.equal(code, 0);
	assert.match(out, /skipped — --skip-upload/);
	assert.equal((await calls()).filter((call) => call.bin === 'npx').length, 0);
});

test('a failed upload is reported with the usual cause', async () => {
	ascOk();
	setBin('npx', [['eas-cli@latest submit', { out: '', code: 1 }]]);
	const dir = await submitRepo();
	await assert.rejects(() => submit({ dir }), /eas submit failed \(exit 1\)/);
});

test('a build Apple rejected in processing stops the run', async () => {
	ascOk({ builds: { data: [{ id: 'b', attributes: { version: '42', processingState: 'INVALID' } }] } });
	const dir = await submitRepo();
	await assert.rejects(() => submit({ dir, flags: { 'skip-upload': true } }), /build processing invalid/);
});

test('a processing budget that runs out says what the last state was', async () => {
	ascOk({ builds: { data: [{ id: 'b', attributes: { version: '42', processingState: 'PROCESSING' } }] } });
	const dir = await submitRepo();
	await assert.rejects(
		() => submit({ dir, flags: { 'skip-upload': true, timeout: 1 } }),
		/timed out after 1s waiting for processing; last state was PROCESSING/,
	);
});

test('an app with no builds at all is reported the same way', async () => {
	ascOk({ builds: { data: [] } });
	const dir = await submitRepo();
	await assert.rejects(
		() => submit({ dir, flags: { 'skip-upload': true, timeout: 1 } }),
		/last state was no builds returned/,
	);
});

test('validate findings stop the submission, and --force pushes past them', async () => {
	const dirty = {
		summary: { blocking: 1, errors: 1 },
		checks: [{ id: 'privacy', severity: 'ERROR', message: 'privacy policy URL missing' }, { id: 'note', severity: 'info', message: 'advisory' }],
		remediation: { steps: [{ order: 1, blocking: true, message: 'add a privacy URL', remediation: 'store/app-info' }] },
	};
	ascOk({ validate: dirty });
	const dir = await submitRepo();
	await assert.rejects(() => submit({ dir, flags: { 'skip-upload': true } }), /validate reported problems — not submitting/);

	const { code, out } = await submit({ dir, flags: { 'skip-upload': true, force: true } });
	assert.equal(code, 0);
	assert.match(out, /privacy policy URL missing/);
	assert.match(out, /remediation plan/);
	assert.match(out, /--force: submitting a version validate says will be rejected/);
});

test('an unreadable validate is unknown, not clean', async () => {
	ascOk({ validate: null });
	setBin('asc', [...VERSION, ['builds list', { out: VALID_BUILD }], ['review submit', { out: { data: {} } }]]);
	const dir = await submitRepo();
	await assert.rejects(() => submit({ dir, flags: { 'skip-upload': true } }), /cannot confirm the version is submittable/);
	const { code, out } = await submit({ dir, flags: { 'skip-upload': true, force: true } });
	assert.equal(code, 0);
	assert.match(out, /treating readiness as unknown/);
});

test('a refused review submission surfaces asc stderr and where to check', async () => {
	ascOk();
	setBin('asc', [...VERSION, ['builds list', { out: VALID_BUILD }], ['^validate', { out: CLEAN_VALIDATE }], ['review submit', { out: '', err: 'version not ready', code: 1 }]]);
	setBin('npx', [['eas-cli@latest submit', { out: 'uploaded' }]]);
	const dir = await submitRepo();
	await assert.rejects(() => submit({ dir, flags: { 'skip-upload': true } }), /asc review submit exited 1/);
});

test('a build with no reportable state yet still resolves once Apple reports one', async () => {
	// Apple's own dashboard shows builds sitting with no processingState at
	// all before the pipeline picks them up; the poll message has to say
	// something honest ("unknown") rather than crash on the missing field,
	// and has to keep polling — with the real timer — until it clears.
	await resetCalls();
	setBin('asc', [
		...VERSION,
		['builds list', { out: { data: [{ id: 'b', attributes: {} }] } }],
		['^validate', { out: CLEAN_VALIDATE }],
		['review submit', { out: { data: { id: 'sub-1' } } }],
	]);
	setBin('npx', [['eas-cli@latest submit', { out: 'uploaded' }]]);
	const dir = await submitRepo();
	const pending = capture(() => inDir(dir, () => run({ args: [], flags: { 'skip-upload': true, timeout: 5 } })));
	while ((await calls()).filter((c) => c.args.join(' ').includes('builds list')).length < 1) {
		await new Promise((r) => setTimeout(r, 5));
	}
	setBin('asc', [
		...VERSION,
		['builds list', { out: { data: [{ id: 'b', attributes: { version: '42', processingState: 'VALID', uploadedDate: '2026-09-01' } }] } }],
		['^validate', { out: CLEAN_VALIDATE }],
		['review submit', { out: { data: { id: 'sub-1' } } }],
	]);
	const { result, out } = await pending;
	assert.equal(result, 0);
	assert.match(out, /poll 1: unknown/);
	assert.match(out, /build 42 \(2026-09-01\) processed/);
});

test('a validate response this parser has never seen still resolves clean, not crashed', async () => {
	// Not every ASC account/role returns the documented shape; an object where
	// `checks` and `remediation` are present but hold none of the recognised
	// array keys, and no `summary` at all, must read as "nothing blocking"
	// rather than throw reading .length off something that is not an array.
	ascOk({ validate: { checks: { note: 'nothing structured' }, remediation: {} } });
	const dir = await submitRepo();
	const { code, out } = await submit({ dir, flags: { 'skip-upload': true } });
	assert.equal(code, 0);
	assert.match(out, /validate is clean/);
});

test('the readiness table renders every shape a check and a plan step can arrive in', async () => {
	const odd = {
		summary: { errors: 2 }, // no `blocking` key — falls back to `errors`
		checks: [
			{ checkId: 'c1', severity: 'WARNING', message: 'needs review' }, // id via checkId, warning mark
			{ severity: 'NOTICE' }, // unrecognised level, no message, no id/checkId at all
			{ message: 'no severity given' }, // severity missing entirely
		],
		remediation: { steps: [{ order: 1, message: 'do X' }] }, // non-blocking step
	};
	ascOk({ validate: odd });
	const dir = await submitRepo();
	const { code, out } = await submit({ dir, flags: { 'skip-upload': true, force: true } });
	assert.equal(code, 0);
	assert.match(out, /needs review/);
	assert.match(out, /no severity given/);
	assert.match(out, /1\. do X/); // no "blocking" prefix on a non-blocking step
});

test('a failed build is named by whatever identifying field it has, down to none at all', async () => {
	ascOk({ builds: { data: [{ attributes: { buildNumber: '9', processingState: 'FAILED' } }] } });
	let dir = await submitRepo();
	await assert.rejects(() => submit({ dir, flags: { 'skip-upload': true } }), /failed for 9 \(no date\)/);

	ascOk({ builds: { data: [{ attributes: { processingState: 'FAILED' } }] } });
	dir = await submitRepo();
	await assert.rejects(() => submit({ dir, flags: { 'skip-upload': true } }), /failed for \? \(no date\)/);
});

test('a build reported without the usual attributes wrapper still resolves', async () => {
	// Not every asc version nests build fields under `attributes`.
	ascOk({ builds: { data: [{ id: 'b', version: '42', processingState: 'VALID', uploadedDate: '2026-09-01' }] } });
	const dir = await submitRepo();
	const { code, out } = await submit({ dir, flags: { 'skip-upload': true } });
	assert.equal(code, 0);
	assert.match(out, /build 42 \(2026-09-01\) processed/);
});

test('a processed build with no id refuses to guess which one to submit', async () => {
	ascOk({ builds: { data: [{ attributes: { version: '42', processingState: 'VALID', uploadedDate: '2026-09-01' } }] } });
	const dir = await submitRepo();
	await assert.rejects(() => submit({ dir, flags: { 'skip-upload': true } }), /no processed build id to attach/);
});

test('--build names the id explicitly when the processed build did not carry one', async () => {
	ascOk({
		builds: { data: [{ attributes: { version: '42', processingState: 'VALID', uploadedDate: '2026-09-01' } }] },
		review: { data: { id: 'sub-2' } },
	});
	const dir = await submitRepo();
	const { code, out } = await submit({ dir, flags: { 'skip-upload': true, build: '77' } });
	assert.equal(code, 0);
	assert.match(out, /submitted for review \(build 77\)/);
});

test('a refused review submission with no stderr at all still points at where to check', async () => {
	setBin('asc', [...VERSION, ['builds list', { out: VALID_BUILD }], ['^validate', { out: CLEAN_VALIDATE }], ['review submit', { out: '', code: 1 }]]);
	setBin('npx', [['eas-cli@latest submit', { out: 'uploaded' }]]);
	const dir = await submitRepo();
	// The remediation hint reads asc's stderr; with none captured it must say
	// so plainly rather than print an empty line the operator has to guess at.
	await assert.rejects(() => submit({ dir, flags: { 'skip-upload': true } }), (err) => {
		assert.match(err.message, /asc review submit exited 1/);
		assert.match(err.hint, /no stderr/);
		return true;
	});
});

test('a builds-list call that returns unparseable output is "no builds", not a crash', async () => {
	// asc() falls back to null on empty/unparseable stdout — a different code
	// path than an empty `data` array, and it must read the same to the operator.
	setBin('asc', [...VERSION, ['builds list', { out: '' }]]);
	const dir = await submitRepo();
	await assert.rejects(
		() => submit({ dir, flags: { 'skip-upload': true, timeout: 1 } }),
		/last state was no builds returned/,
	);
});

test('--dry-run walks every step without touching Apple', async () => {
	ascOk();
	const dir = await submitRepo();
	setDryRun(true);
	try {
		const { code, out } = await submit({ dir });
		assert.equal(code, 0);
		assert.match(out, /dry run — nothing uploaded/);
		assert.match(out, /would poll `asc builds list/);
		assert.match(out, /would run `asc review submit/);
	} finally {
		setDryRun(false);
	}
});

test('a version App Store Connect does not have yet is created, and the build attached before validate', async () => {
	setBin('asc', [
		['versions list', { out: { data: [] } }],
		['versions create', { out: { data: { id: 'ver-new', attributes: { versionString: '1.2.0' } } } }],
		['versions attach-build', { out: { data: { id: 'ver-new' } } }],
		['builds list', { out: VALID_BUILD }],
		['^validate', { out: CLEAN_VALIDATE }],
		['review submit', { out: { data: { id: 'sub-1' } } }],
	]);
	const dir = await submitRepo();
	const { code, out } = await submit({ dir, flags: { 'skip-upload': true } });
	assert.equal(code, 0);
	assert.match(out, /created IOS version 1.2.0/);
	assert.match(out, /build build-9 attached to version 1.2.0/);

	const order = (await calls()).filter((call) => call.bin === 'asc').map((call) => call.args.slice(0, 2).join(' '));
	assert.ok(order.indexOf('versions attach-build') < order.indexOf('validate --app'), `attach before validate: ${order}`);
	const attach = (await calls()).find((call) => call.args[1] === 'attach-build');
	assert.deepEqual(attach?.args.slice(2, 6), ['--version-id', 'ver-new', '--build', 'build-9']);
});

test('an existing version is reused, not created again', async () => {
	ascOk();
	const dir = await submitRepo();
	const { code, out } = await submit({ dir, flags: { 'skip-upload': true } });
	assert.equal(code, 0);
	assert.match(out, /asc version 1.2.0 exists · PREPARE_FOR_SUBMISSION/);
	assert.equal((await calls()).filter((call) => call.args[1] === 'create').length, 0);
});

test('a refused version create stops before validate and says why Apple usually refuses', async () => {
	setBin('asc', [
		['versions list', { out: { data: [] } }],
		['versions create', { out: '', err: 'another version is already editable', code: 1 }],
		['builds list', { out: VALID_BUILD }],
	]);
	const dir = await submitRepo();
	await assert.rejects(
		() => submit({ dir, flags: { 'skip-upload': true } }),
		(err) => /could not create IOS version 1.2.0/.test(err.message) && /another version is already editable/.test(err.hint) && /one editable version/.test(err.hint),
	);
	assert.equal((await calls()).filter((call) => call.args[0] === 'validate').length, 0);
});

test('a create that succeeds without an id is still a failure, since nothing can attach to it', async () => {
	setBin('asc', [
		['versions list', { out: { data: [] } }],
		['versions create', { out: { data: {} } }],
		['builds list', { out: VALID_BUILD }],
	]);
	const dir = await submitRepo();
	await assert.rejects(() => submit({ dir, flags: { 'skip-upload': true } }), /could not create IOS version/);
});

test('a refused attach surfaces asc stderr', async () => {
	setBin('asc', [
		VERSION[0],
		['versions attach-build', { out: '', err: 'build is not valid for this version', code: 1 }],
		['builds list', { out: VALID_BUILD }],
	]);
	const dir = await submitRepo();
	await assert.rejects(
		() => submit({ dir, flags: { 'skip-upload': true } }),
		(err) => /attach-build exited 1/.test(err.message) && /not valid for this version/.test(err.hint),
	);
});

test('--dry-run narrates the version create and attach without performing them', async () => {
	setBin('asc', [['versions list', { out: { data: [] } }], ['builds list', { out: VALID_BUILD }], ['^validate', { out: CLEAN_VALIDATE }]]);
	setBin('npx', [['eas-cli@latest submit', { out: 'uploaded' }]]);
	const dir = await submitRepo();
	setDryRun(true);
	try {
		const { code, out } = await submit({ dir });
		assert.equal(code, 0);
		assert.match(out, /would run `asc versions create --app 111 --version 1.2.0 --platform IOS`/);
		assert.match(out, /would run `asc versions attach-build --version-id <id> --build <id>`/);
	} finally {
		setDryRun(false);
	}
});

test('a listed version with no id, or a refused attach with no stderr, is still a named failure', async () => {
	setBin('asc', [['versions list', { out: { data: [{ attributes: { versionString: '1.2.0' } }] } }], ['builds list', { out: VALID_BUILD }]]);
	const dir = await submitRepo();
	await assert.rejects(() => submit({ dir, flags: { 'skip-upload': true } }), /listed version 1.2.0 without an id/);

	setBin('asc', [VERSION[0], ['versions attach-build', { out: '', code: 1 }], ['builds list', { out: VALID_BUILD }]]);
	await assert.rejects(
		() => submit({ dir, flags: { 'skip-upload': true } }),
		(err) => /attach-build exited 1/.test(err.message) && err.hint === 'no stderr',
	);
});

test('--testflight uploads and waits, then stops before any App Store version or review', async () => {
	ascOk();
	const dir = await submitRepo();
	const { code, out } = await submit({ dir, flags: { testflight: true, json: true } });
	assert.equal(code, 0);
	assert.match(out, /submit Demo 1\.2\.0 to TestFlight/);
	assert.match(out, /binary uploaded to App Store Connect/);
	assert.match(out, /build 42 \(2026-09-01\) processed/);
	assert.match(out, /on TestFlight — not submitted for review/);
	assert.match(out, /ship submit --skip-upload --version 1\.2\.0/);

	const touched = JSON.stringify(await calls());
	assert.doesNotMatch(touched, /versions/, 'no App Store version listed, created or attached');
	assert.doesNotMatch(touched, /validate/);
	assert.doesNotMatch(touched, /review/);
	assert.match(touched, /builds/, 'it did poll processing');

	const summary = JSON.parse(out.slice(out.lastIndexOf('{')));
	assert.equal(summary.testflight, true);
	assert.equal(summary.uploaded, true);
	assert.equal(summary.buildId, 'build-9');
	assert.equal(summary.submitted, false);
	assert.equal(summary.validated, null);
});

test('--testflight refuses --force, which it would never use', async () => {
	const dir = await submitRepo();
	await assert.rejects(() => submit({ dir, flags: { testflight: true, force: true } }), /--force has nothing to override with --testflight/);
});

test('--testflight --dry-run narrates the upload and poll and stops there', async () => {
	ascOk();
	const dir = await submitRepo();
	setDryRun(true);
	try {
		const { code, out } = await submit({ dir, flags: { testflight: true } });
		assert.equal(code, 0);
		assert.match(out, /dry run — nothing uploaded/);
		assert.match(out, /would stop here, on TestFlight/);
		assert.doesNotMatch(out, /attach build to version/);
	} finally {
		setDryRun(false);
	}
});
