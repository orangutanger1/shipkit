// `.asc/ota-log.json`: one row per update the branch was made to serve.
//
// eas keeps the update but not the commit it was built from, and the app repo
// keeps the commit but not the update id. Glovebox bridged the two by hand in
// its funnel register. This file is that bridge, written by `ship ota` itself
// after the served manifest is confirmed, and read back for "changed since the
// last OTA" and for `--rollback previous`.
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** @typedef {import('../config.mjs').Config} Config */
/**
 * @typedef {{updateId: string, group: string|null, platform: string, branch: string, environment: string,
 *   runtime: string, commit: string|null, dirty: boolean, message: string, at: string, rollbackOf?: string}} OtaLogEntry
 */

/** @param {Config} cfg */
const OTA_LOG_PATH = (cfg) => join(cfg.root, '.asc', 'ota-log.json');

/**
 * Every row, oldest first. A missing or unreadable file is an empty log: the
 * log informs, it never gates a publish.
 * @param {Config} cfg
 * @returns {Promise<OtaLogEntry[]>}
 */
export async function readOtaLog(cfg) {
	const file = OTA_LOG_PATH(cfg);
	if (!existsSync(file)) return [];
	try {
		const parsed = JSON.parse(await readFile(file, 'utf8'));
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

/**
 * @param {Config} cfg
 * @param {OtaLogEntry[]} entries
 */
export async function appendOtaLog(cfg, entries) {
	const file = OTA_LOG_PATH(cfg);
	const log = [...(await readOtaLog(cfg)), ...entries];
	await mkdir(dirname(file), { recursive: true });
	await writeFile(file, `${JSON.stringify(log, null, '\t')}\n`);
}

