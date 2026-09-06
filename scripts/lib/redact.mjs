// The identifiers that must never reach test/fixtures/live/.
//
// These fixtures are captured from a real account and committed to a public
// repository, so anything that names the account is rewritten on the way in.
// Shapes are never touched: a placeholder has the same format and length as the
// value it replaces, because the shape is the entire point of these files.
//
// Nothing here lists a real value. The first version of this file held a
// real→placeholder table, which published exactly the identifiers it existed to
// hide. So structured ids are matched by *pattern* and replaced with a stable
// pseudonym derived from a hash, and free text that no pattern can catch — an
// organisation's name, an app's display name — comes from
// `scripts/lib/redact.local.json`, which is gitignored and stays on the
// operator's machine.
//
// Presigned download URLs get special treatment: Apple hands out S3 links
// carrying X-Amz-Credential, X-Amz-Security-Token and X-Amz-Signature. They
// expire, but they are credential material and do not belong in git at all.
//
// `scripts/recapture-live.mjs` applies this to every payload it writes, so a
// re-capture cannot quietly put the real values back.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** Free-text names, `{"real": "placeholder"}`, from an untracked file. Optional. */
const local = (() => {
	try {
		return /** @type {Record<string, string>} */ (
			JSON.parse(readFileSync(new URL('./redact.local.json', import.meta.url), 'utf8'))
		);
	} catch {
		return /** @type {Record<string, string>} */ ({});
	}
})();

/** Stable digits for a value, so cross-references between fixtures still line up. */
const digitsFor = (/** @type {string} */ value, /** @type {number} */ length) =>
	BigInt(`0x${createHash('sha256').update(value).digest('hex').slice(0, 16)}`)
		.toString()
		.padStart(length, '0')
		.slice(-length);

/** Same, in the hex alphabet RevenueCat and Apple use for object ids. */
const hexFor = (/** @type {string} */ value, /** @type {number} */ length) =>
	createHash('sha256').update(value).digest('hex').slice(0, length);

/**
 * Structured identifiers, by shape. Each replacement is a pure function of the
 * value, so the same id always becomes the same placeholder.
 * @type {[RegExp, (...args: any[]) => string][]}
 */
const PATTERNS = [
	// Presigned URLs: keep the host and path shape, drop every credential param.
	[/"(https:\/\/[^"]*?)\?[^"]*X-Amz-Signature[^"]*"/g, (_m, url) => `"${url}?X-Amz-Signature=REDACTED"`],
	// Apple's asset CDN paths embed a per-upload token.
	[/(PurpleSource\d+\/v4\/)[^"]+?(\/[^/"]+\.png)/g, (_m, head, tail) => `${head}REDACTED${tail}`],
	// UUIDs, replaced with a well-formed v4 that is stable per source value.
	[
		/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
		(/** @type {string} */ m) => {
			const h = hexFor(m, 32);
			return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(12, 15)}-8${h.slice(15, 18)}-${h.slice(18, 30)}`;
		},
	],
	// RevenueCat object ids, which announce their type in a prefix.
	[
		/\b(proj|app|prod|ofrng|entl|pkg)([0-9a-f]{8,})\b/g,
		(/** @type {string} */ m, /** @type {string} */ kind, /** @type {string} */ rest) =>
			`${kind}${hexFor(m, rest.length)}`,
	],
	// Reverse-DNS bundle ids. `com.example.*` is already a placeholder; Apple's
	// own reverse-DNS strings name Apple, not the operator.
	[
		/\b(com|io|app|net|org|dev)((?:\.[a-z0-9-]+){2,})\b/g,
		(/** @type {string} */ m, /** @type {string} */ tld) =>
			m.startsWith('com.example') || m.startsWith('com.apple') ? m : `${tld}.example.${hexFor(m, 8)}`,
	],
	// Bare numeric ids: App Store app ids, Apple Ads org and user ids. Seven
	// digits is below any real one and above a year, a price or a byte count.
	[/(?<![\w.-])\d{7,12}(?![\w.-])/g, (/** @type {string} */ m) => digitsFor(m, m.length)],
];

/**
 * Rewrite every real identifier in a serialised payload. Run it once, on
 * capture: the output contains nothing that hashes back to a real value.
 * @param {string} text
 * @returns {string}
 */
export function redactText(text) {
	let out = text;
	for (const [real, placeholder] of Object.entries(local)) out = out.replaceAll(real, placeholder);
	for (const [pattern, replace] of PATTERNS) out = out.replace(pattern, replace);
	return out;
}

/**
 * @param {unknown} payload
 * @returns {unknown}
 */
export const redactPayload = (payload) => JSON.parse(redactText(JSON.stringify(payload)));
