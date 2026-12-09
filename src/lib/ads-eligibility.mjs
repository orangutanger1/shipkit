// Ad eligibility — can this app serve where the plan targets it?
//
// `POST /v1/eligibilities/apps/query`, filtered on `adamId`. Verified live
// 2026-12-08: one row per supply placement × storefront × device class,
//   {adamId, supplyPlacement, supplySource, countryOrRegion, deviceClass, minAge, state}
// with `state` ELIGIBLE or INELIGIBLE. The preview guide promised a `reasons`
// array; none came back. A storefront the app is not offered in has no rows at
// all, so "absent" is the same verdict as "ineligible".
//
// Without this, `ads sync` happily creates a campaign in a storefront where the
// app cannot serve, and the only symptom is a zero-impression report a week on.
import { ShipError, c, table, warn } from '../log.mjs';
import { errMessage } from './util.mjs';
import { v1Query } from './ads-http.mjs';

const PATH = 'eligibilities/apps/query';

/** @typedef {{campaign: string, country: string, placement: string, verdict: 'ineligible'|'not offered'}} Blocked */

/**
 * Every eligibility row Apple has for the app.
 * @param {string|number} org @param {string|number} adamId @returns {Promise<any[]>}
 */
export function pullEligibility(org, adamId) {
	return v1Query(PATH, { adAccountId: org }, { filters: [{ field: 'adamId', operator: 'EQUALS', value: Number(adamId) }] });
}

/**
 * The (campaign, storefront, placement) pairs a plan would turn on where the
 * app cannot serve. A pair is fine when either device class is ELIGIBLE: a
 * campaign serves on iPhone and iPad alike, and an iPad-only refusal (the Today
 * tab, commonly) costs nothing. A paused campaign is not checked — it serves
 * nowhere.
 * @param {any[]} planned @param {any[]} rows @returns {Blocked[]}
 */
export function ineligibleTargets(planned, rows) {
	/** @type {Map<string, boolean>} */
	const seen = new Map();
	for (const r of rows) {
		const key = `${r?.countryOrRegion}|${r?.supplyPlacement}`;
		seen.set(key, Boolean(seen.get(key)) || r?.state === 'ELIGIBLE');
	}
	/** @type {Blocked[]} */
	const out = [];
	for (const cp of planned) {
		if ((cp?.status ?? 'ENABLED') === 'PAUSED') continue;
		for (const country of cp.countriesOrRegions ?? [])
			for (const placement of cp.supplySources ?? ['APPSTORE_SEARCH_RESULTS']) {
				const known = seen.get(`${country}|${placement}`);
				if (known === true) continue;
				out.push({ campaign: String(cp.name ?? ''), country, placement, verdict: known === false ? 'ineligible' : 'not offered' });
			}
	}
	return out;
}

/**
 * Refuse a sync that would serve where the app cannot. A failed check is a
 * warning, not a refusal: sync is no worse off than before the check existed.
 * @param {{org: string|number, adamId: string|number|null, planned: any[], skip?: boolean, pull?: typeof pullEligibility}} opts
 * @returns {Promise<Blocked[]>}
 */
export async function eligibilityGate({ org, adamId, planned, skip = false, pull = pullEligibility }) {
	if (skip || !adamId) return [];
	let rows;
	try {
		rows = await pull(org, adamId);
	} catch (err) {
		warn(`could not check where app ${adamId} may serve ads — ${errMessage(err)}`);
		return [];
	}
	const blocked = ineligibleTargets(planned, rows);
	if (!blocked.length) return [];
	process.stdout.write('\n');
	warn(`${blocked.length} target(s) where app ${adamId} cannot serve ads`);
	table(blocked, [
		{ header: 'campaign', get: (b) => b.campaign },
		{ header: 'storefront', get: (b) => b.country },
		{ header: 'placement', get: (b) => b.placement },
		{ header: 'verdict', get: (b) => (b.verdict === 'ineligible' ? c.red('ineligible') : c.yellow('not offered')) },
	]);
	throw new ShipError('the plan targets storefronts or placements where Apple will not serve this app', {
		hint: 'drop them from campaign-plan.json (countriesOrRegions / supplySources), check the app is released in those storefronts and its age rating, or pass --skip-eligibility to sync anyway',
	});
}
