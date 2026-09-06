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

/** The app the ASC captures were taken against. */
export const LIVE_APP = {
	appId: '7096769842',
	bundleId: 'com.example.smoke',
	version: '1.0',
	versionId: 'e642fe6f-e3f3-4fc5-8928-133b674637d1',
	localizationId: '78ae834d-eb59-41f6-81a4-8616f8e43b9c',
	adsOrgId: '96319436',
};
