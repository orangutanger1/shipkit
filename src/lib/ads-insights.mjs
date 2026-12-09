// `ship ads share` and `ship ads popularity` — the two read-only insight
// reports v1 added. Kept out of commands/ads.mjs, which is the campaign
// lifecycle (plan → sync → report → mine); these spend nothing and write nothing.
import { loadConfig } from '../config.mjs';
import { ShipError } from '../log.mjs';
import { gate, requireOrg } from './ads-auth.mjs';
import { movers, popularityWindow, printPopularity, pullPopularity, requireGenre } from './ads-popularity.mjs';
import { printShare, pullShare, summariseShare } from './ads-share.mjs';
import { DAY_MS } from './dates.mjs';
import { num } from './fmt.mjs';
import { emit } from './output.mjs';

/** @typedef {{flags: Record<string, any>}} InsightCtx */

/**
 * `ship ads share` — of the impressions each search term served, how many were
 * yours, week by week. The answer `ads report` cannot give: whether a term
 * that spent without installing lost the auction or never entered it.
 * @param {InsightCtx} ctx @returns {Promise<number>}
 */
export async function share({ flags }) {
	const cfg = await loadConfig(undefined, { optional: true });
	await gate(cfg);
	const org = requireOrg(cfg, flags);
	// Apple caps a weekly share query at 28 days; `--to` slides the four weeks back.
	const weeks = Math.min(4, Math.max(1, num(flags.weeks, 4)));
	const now = flags.to ? Date.parse(`${String(flags.to)}T00:00:00Z`) + DAY_MS : Date.now();
	if (Number.isNaN(now)) throw new ShipError(`--to "${flags.to}" is not a date`, { hint: 'YYYY-MM-DD' });
	const window = popularityWindow({ count: weeks, now });
	const country = flags.country ? String(flags.country) : null;
	const terms = summariseShare(await pullShare(org, { window, adamId: cfg?.asc?.appId ?? null, country }));
	if (flags.json) return emit({ window, terms });
	printShare({ window, terms, top: Math.max(1, num(flags.top, 25)) });
	return 0;
}

/**
 * `ship ads popularity` — Apple's search-term popularity leaderboard for one
 * genre and storefront: the top 500 terms, and how each moved since the period
 * before. Read-only; it spends nothing.
 * @param {InsightCtx} ctx @returns {Promise<number>}
 */
export async function popularity({ flags }) {
	const cfg = await loadConfig(undefined, { optional: true });
	await gate(cfg);
	const org = requireOrg(cfg, flags);
	const genre = requireGenre(flags.genre, cfg?.ads?.genre);
	const country = String(flags.country ?? 'US').toUpperCase();
	const contains = flags.contains ? String(flags.contains).trim().toLowerCase() : null;
	const window = popularityWindow({ monthly: Boolean(flags.monthly) });
	const board = movers(await pullPopularity(org, { genre, country, contains, window }));
	if (flags.seeds) {
		process.stdout.write(`${board.terms.map((t) => t.term).join(',')}\n`);
		return board.terms.length ? 0 : 1;
	}
	if (flags.json) return emit({ genre, country, contains, window, ...board });
	printPopularity({ genre, country, contains, board, top: Math.max(1, num(flags.top, 25)) });
	return 0;
}
