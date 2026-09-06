// Loader for `live/` — the payloads in there were captured from the real App
// Store Connect and RevenueCat APIs, not written by hand. Two of the seven bugs
// the last live audit found had survived a full test suite because the stub in
// the test carried a shape Apple never sends, so a test that asserts on a real
// contract loads it from here.
//
// `live/index.json` names the command behind every file. Prefer these over an
// inline literal whenever the assertion is about the shape of a response.
import { readFileSync } from 'node:fs';

/** @param {string} rel @returns {import('../../src/exec.mjs').Json} */
const load = (rel) => JSON.parse(readFileSync(new URL(`./live/${rel}`, import.meta.url), 'utf8'));

/**
 * A captured `asc` response, by file name minus the extension — the slugs in
 * `live/index.json`, e.g. `ads-auth-status`, `validate`, `age-rating-view`.
 *
 * Returns a fresh deep copy each call: tests mutate what they get back to build
 * near-miss variants, and a shared object would leak that into the next test.
 *
 * @param {string} slug
 * @returns {any}
 */
export const liveAsc = (slug) => structuredClone(load(`asc/${slug}.json`));

/** A captured RevenueCat v2 response: `projects`, `apps`, `products`, `offerings`, `entitlements`, `metrics`.
 * @param {string} slug
 * @returns {any}
 */
export const liveRc = (slug) => structuredClone(load(`revenuecat/${slug}.json`));

/**
 * A captured Apple Ads **v1 HTTP** response — the raw bodies from
 * `api.ads.apple.com/v1`, which no `asc` subcommand produces:
 * `me-unauthorized-401`, `me-no-auth-header-401`.
 * @param {string} slug
 * @returns {any}
 */
export const liveAdsV1 = (slug) => structuredClone(load(`ads-v1/${slug}.json`));

/** The app the ASC captures were taken against. */
export const LIVE_APP = {
	appId: '5033285499',
	bundleId: 'com.example.smoke',
	version: '1.0',
	versionId: 'b37d2e7b-38ff-4a61-8c3e-2f4f469457a8',
	localizationId: '41d35ccf-00e4-47b7-8195-96cca2bd03b6',
	adsOrgId: '35984979',
};
