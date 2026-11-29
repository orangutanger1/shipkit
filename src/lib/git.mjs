// What git says about the tree `ship ota` is about to bundle.
//
// `expo export` reads the working tree, not a commit, so an uncommitted edit
// ships exactly as surely as a committed one — and leaves nothing behind to
// say which code the phones are running. On 2026-10-28 the only way to know
// what one of glovebox's OTAs contained was a hand-run `git diff` against the
// commit of the update before it. This reads the same facts mechanically.
import { run } from '../exec.mjs';

/**
 * @typedef {{sha: string|null, dirty: string[], untracked: string[]}} GitState
 * `dirty` holds tracked paths with uncommitted changes; `untracked` holds
 * paths git does not know about (directories collapsed, as `git status` shows them).
 */

/** ship's own state under .asc/ is written by ship itself, so it never counts as drift. */
const ALWAYS_IGNORED = ['.asc/'];

/**
 * @param {string} dir
 * @param {string[]} args
 */
const git = (dir, args) => run('git', ['-C', dir, ...args], { allowFail: true });

/**
 * Pathspecs scoping a git command to `dir` minus `ignore`.
 * @param {string[]} ignore paths relative to `dir`
 * @returns {string[]}
 */
function pathspec(ignore = []) {
	return ['--', '.', ...[...ALWAYS_IGNORED, ...ignore].map((p) => `:(exclude)${p}`)];
}

/**
 * The commit, the uncommitted tracked changes and the untracked files under
 * `dir`, or `null` when `dir` is not inside a git work tree.
 * @param {string} dir
 * @param {string[]} [ignore] paths relative to `dir` that never count
 * @returns {Promise<GitState|null>}
 */
export async function gitState(dir, ignore = []) {
	// git missing from PATH is "cannot say", not a crash: the publish gates
	// that matter (native graph, environment) do not depend on it.
	const inside = await git(dir, ['rev-parse', '--is-inside-work-tree']).catch(() => null);
	if (!inside || inside.code !== 0 || inside.stdout.trim() !== 'true') return null;
	const head = await git(dir, ['rev-parse', 'HEAD']);
	const sha = head.code === 0 ? head.stdout.trim() : null;
	const status = await git(dir, ['status', '--porcelain=v1', '--untracked-files=normal', ...pathspec(ignore)]);
	/** @type {string[]} */
	const dirty = [];
	/** @type {string[]} */
	const untracked = [];
	for (const line of status.stdout.split('\n')) {
		if (line.length < 4) continue;
		const path = line.slice(3);
		(line.startsWith('??') ? untracked : dirty).push(path);
	}
	return { sha, dirty, untracked };
}

/**
 * `git diff --stat` from `from` to HEAD under `dir`, or `null` when `from` is
 * not a commit this clone has.
 * @param {string} dir
 * @param {string} from
 * @param {string[]} [ignore]
 * @returns {Promise<string|null>}
 */
export async function diffStatSince(dir, from, ignore = []) {
	const known = await git(dir, ['cat-file', '-e', `${from}^{commit}`]);
	if (known.code !== 0) return null;
	const res = await git(dir, ['diff', '--stat', from, 'HEAD', ...pathspec(ignore)]);
	return res.code === 0 ? res.stdout.trimEnd() : null;
}
