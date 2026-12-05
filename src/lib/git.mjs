// What git says about the tree `ship ota` is about to bundle.
//
// `expo export` reads the working tree, not a commit, so an uncommitted edit
// ships exactly as surely as a committed one — and leaves nothing behind to
// say which code the phones are running. On 2026-10-28 the only way to know
// what one of glovebox's OTAs contained was a hand-run `git diff` against the
// commit of the update before it. This reads the same facts mechanically.
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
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

/**
 * The main checkout's top-level directory when `dir` sits in a linked
 * worktree (`git worktree add`), or `null` when `dir` is the main checkout or
 * not in git at all.
 *
 * ship keeps state under `.asc/` that git does not carry between worktrees
 * when it is ignored, so a build run from a worktree writes a baseline the
 * main checkout never sees — and reports "no baseline on record" for one the
 * main checkout has had for months. That is how glovebox's 1.3.4 build went
 * out from ~/glovebox-expo58 on 2026-12-04.
 * @param {string} dir
 * @returns {Promise<{main: string, top: string}|null>}
 */
export async function linkedWorktree(dir) {
	const top = await git(dir, ['rev-parse', '--show-toplevel']).catch(() => null);
	if (!top || top.code !== 0) return null;
	const list = await git(dir, ['worktree', 'list', '--porcelain']);
	const first = list.stdout.split('\n').find((l) => l.startsWith('worktree '));
	if (!first) return null;
	const main = first.slice('worktree '.length).trim();
	const here = top.stdout.trim();
	return main === here ? null : { main, top: here };
}

/**
 * Bytes git tracks under `dir`, in total and per top-level entry, largest
 * first. `null` outside a git work tree. Files listed but missing on disk
 * (deleted, not yet committed) count as zero.
 * @param {string} dir
 * @returns {Promise<{total: number, byEntry: Array<{entry: string, bytes: number}>}|null>}
 */
export async function trackedSize(dir) {
	const res = await git(dir, ['ls-files', '-z']).catch(() => null);
	if (!res || res.code !== 0) return null;
	/** @type {Map<string, number>} */
	const byEntry = new Map();
	let total = 0;
	for (const rel of res.stdout.split('\0')) {
		if (!rel) continue;
		const bytes = await stat(join(dir, rel)).then((s) => s.size, () => 0);
		total += bytes;
		const entry = rel.includes('/') ? `${rel.slice(0, rel.indexOf('/'))}/` : rel;
		byEntry.set(entry, (byEntry.get(entry) ?? 0) + bytes);
	}
	return {
		total,
		byEntry: [...byEntry].map(([entry, bytes]) => ({ entry, bytes })).sort((a, b) => b.bytes - a.bytes),
	};
}
