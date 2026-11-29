// The App Store version record that submit, meta and preflight all assume exists.
//
// Apple does not create a version when a build lands; someone has to click "+"
// in App Store Connect. Every downstream step reads that record — preflight
// fails on it, meta apply refuses without it, validate has nothing to check,
// review submit has nothing to attach to — so a fresh version number stopped
// the whole chain at the first gate. These helpers make "the version exists and
// carries this build" something ship arranges rather than something it assumes.
import { asc, ascMutate } from '../exec.mjs';
import { ShipError, good, info, note } from '../log.mjs';
import { rowsOf } from './asc-report.mjs';

/** @type {(row: any) => Record<string, any>} */
const attrs = (row) => row?.attributes ?? row;

/**
 * Find the version, creating it when it is missing.
 * Returns `id: null` only on a dry run that would have created it.
 * @param {{appId: string, version: string, platform?: string, dry?: boolean}} opts
 * @returns {Promise<{id: string|null, created: boolean, state: string|null}>}
 */
export async function ensureVersion({ appId, version, platform = 'IOS', dry = false }) {
	const rows = rowsOf(
		await asc(['versions', 'list', '--app', appId, '--version', version, '--platform', platform], {
			fallback: null,
			allowFail: true,
		}),
	);
	/** @type {any} */
	const hit = rows.find((r) => attrs(r).versionString === version) ?? null;
	if (hit) {
		const state = attrs(hit).appStoreState ?? null;
		info(`asc version ${version} exists${state ? ` · ${state}` : ''}`);
		return { id: hit.id == null ? null : String(hit.id), created: false, state };
	}

	if (dry) {
		note(`dry run — would run \`asc versions create --app ${appId} --version ${version} --platform ${platform}\``);
		return { id: null, created: false, state: null };
	}
	const res = await ascMutate(['versions', 'create', '--app', appId, '--version', version, '--platform', platform]);
	/** @type {any} */
	const body = res.data;
	const id = body?.data?.id ?? body?.id;
	if (!res.ok || id == null)
		throw new ShipError(`could not create ${platform} version ${version} in App Store Connect`, {
			hint:
				(res.stderr || 'no stderr').split('\n').slice(-6).join('\n') +
				`\nApple allows one editable version at a time — \`asc versions list --app ${appId}\` shows whether another is still open`,
		});
	good(`created ${platform} version ${version} in App Store Connect`);
	return { id: String(id), created: true, state: 'PREPARE_FOR_SUBMISSION' };
}

/**
 * Attach a processed build to a version, so validate checks the binary that
 * will actually ship instead of reporting "no build" against an empty version.
 * @param {{appId: string, versionId: string|null, buildId: string|null, version: string, dry?: boolean}} opts
 * @returns {Promise<void>}
 */
export async function attachBuild({ appId, versionId, buildId, version, dry = false }) {
	if (dry) {
		note(`dry run — would run \`asc versions attach-build --version-id ${versionId ?? '<id>'} --build ${buildId ?? '<id>'}\``);
		return;
	}
	if (!versionId)
		throw new ShipError(`App Store Connect listed version ${version} without an id`, {
			hint: `\`asc versions list --app ${appId} --version ${version}\` to inspect the record`,
		});
	if (!buildId)
		throw new ShipError('no processed build id to attach', {
			hint: '`asc builds list --app ' + appId + '` should show a VALID build; pass --build <id> to pick one explicitly',
		});
	const res = await ascMutate(['versions', 'attach-build', '--version-id', versionId, '--build', buildId]);
	if (!res.ok)
		throw new ShipError(`asc versions attach-build exited ${res.code}`, {
			hint: (res.stderr || 'no stderr').split('\n').slice(-6).join('\n'),
		});
	good(`build ${buildId} attached to version ${version}`);
}
