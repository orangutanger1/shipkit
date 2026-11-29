---
name: shipping-ios
description: Ship an iOS app with the `ship` CLI — App Store Connect metadata, ASO keyword research, EAS builds, OTA updates, RevenueCat monetization, and Apple Search Ads. Use when the task involves releasing, updating, or growing an iOS app in any repo containing ship.config.json.
---

# Shipping iOS apps

One CLI (`ship`) drives the whole lifecycle; three MCP servers (RevenueCat,
Apple Ads, Astro) cover the conversational half. Prefer `ship` over hand-run
`eas`/`asc` wherever `ship` encodes the step — each wrapper carries a gate
learned from a production incident. Hand-run them only for what `ship` does not
cover, and say so.

This file is the core. Load a reference file only when the task needs it:

| Task | Read |
|---|---|
| Deciding whether/what to build (`ship scout`) | `reference/choosing-what-to-build.md` |
| Listing text, `ship meta …` | `reference/store-listings.md` |
| Keywords (`ship aso …`, Astro) | `reference/keyword-research.md` |
| Screenshots (`ship shots …`) | `reference/screenshots.md` |
| Onboarding and post-install numbers (`ship analytics …`) | `reference/post-install-funnel.md` |
| Paywall, prices, RevenueCat (`ship rc`, `ship price`) | `reference/monetization.md` |
| Apple Search Ads (`ship ads …`) | `reference/acquisition.md` |

## Environment truth

This host is **WSL2 Linux**. There is no macOS, no Xcode, no simulator, no
ruby, no fastlane.

- Native builds happen on **EAS cloud** (`ship build`). Local iOS builds are impossible.
- App Store Connect work happens through the **`asc` CLI** (installed, authenticated).
- **fastlane adds nothing here.** `deliver` → `asc metadata`, `pilot` → `asc testflight`,
  `precheck` → `ship preflight`, `match` → EAS-managed credentials, `gym` → EAS Build.
  The one lane fastlane uniquely owns is `snapshot` (simulator screenshots), which
  needs a Mac; that lives in `ci/screenshots.yml` on a GitHub macOS runner.
- **No simulator screenshots here.** `ship shots plan|validate|upload` works on
  files that already exist. With a committed design spec
  (`store/figma-geometry.json`), `ship shots capture` + `render` build those
  files two other ways — the app's own web build driven headless, or Apple's
  live composites with the caption band repainted. Both are real pixels; neither
  is a simulator. See `reference/screenshots.md`.

## First move in any app repo

```bash
ship doctor      # credentials, tooling, MCP wiring, repo identity
ship status      # review state, builds, revenue, ad spend, OTA safety — one screen
```

`ship doctor` is cheap and answers "why is this broken" faster than reading configs.

## The config

Every repo has `ship.config.json` at its root. It is the only place an app's
identity lives — ASC app id, bundle id, EAS project, RevenueCat project,
entitlement, store dir, locales, legal URLs. Read it before assuming anything.
`ship init` creates or repairs it by auto-detection.

`appDir` matters and is not always the repo root — some repos keep the Expo app
in a subdirectory. Read it; never assume.

## Building the app itself

Two sibling skills cover the stages before a listing exists: **`researching-apps`**
(`ship research …`, competitor evidence that has to cite the storefront) and
**`designing-apps`** (`design/system.json`, `design/ux.json`, the HIG / anti-slop
bar — read it before generating any UI). The order is
`scout → research → design → build → qa → preflight → release`.

## Building and updating

```bash
ship build                       # EAS production build; records the native fingerprint
ship ota --check                 # safe? which commit? what changed since the last OTA?
ship ota --message "…"           # publish (2–3 min — run it in the background)
ship ota --rollback [previous|<id>]
ship submit
ship release                     # preflight → meta → build → submit, gated at every step
```

`ship ota` has three gates. Read its output; each refusal names the fix.

1. **Native graph.** It refuses when native deps or native Expo config keys
   drifted since the last `ship build` (baseline `.asc/native-lock.json`). An OTA
   against changed native deps crashes every installed client on launch.
   `--force` exists; using it is how this breaks in production.
2. **Environment.** It re-runs itself under `eas env:exec <environment>`, exports
   the bundle, and refuses unless every `ota.requiredEnv` key is in the bytes by
   value. Then it checks the manifest the update server actually serves.
3. **Git.** The bundle is the working tree, not a commit. Uncommitted changes to
   tracked files under the app dir refuse the publish (`--allow-dirty` overrides
   and marks it dirty); untracked paths are listed as a warning.
   `ota.ignorePaths` exempts research/docs/asset folders kept beside the app.

Every served update is appended to `.asc/ota-log.json` with its commit and
update group; the short sha is appended to the eas message. `--check` prints the
commit and the diff since the update the branch actually serves (read from the
update server; one published with plain `eas update` is flagged as missing from
the log and found through eas) — read it before publishing to know exactly what
ships. An export OOM-killed (exit 137) retries once at `--max-workers 2`; set
`ota.maxWorkers` on a small host to skip the failed try. `--rollback` republishes an earlier group (default: the
one before the current) and verifies it is served; it refuses a group built for
another runtime. Rolling back by hand is `eas update:republish --group <id>`.

`ota.after` in `ship.config.json` prints a reminder (a string) or runs a command
(`{"run": "…"}`, with `SHIP_OTA_ID`/`SHIP_OTA_GROUP`/`SHIP_OTA_COMMIT`/`SHIP_OTA_BRANCH`)
once the update is served — use it for the repo's own ship log.

`--verbose` streams `expo export`'s asset list; otherwise the run ends on one
`PUBLISHED <id> · <platform> · <branch> · runtime <v> · <sha>` line.

When an app's backend changes a response shape, deploy the backend **before**
the OTA: old clients treat new shapes as errors.

## Before claiming a release is done

`ship preflight` is the gate. It checks listing lint, version coherence between
`app.json` and ASC, the Tier 1 quality report for this version, review state, a
VALID build, an iPhone screenshot set live on App Store Connect for the primary
locale, Apple's own `validate` plan, RevenueCat wiring, reachable legal URLs,
and OTA compatibility. Run it and read the output; do not assert readiness from
the absence of errors elsewhere.

The quality row is `ship qa` (see the `designing-apps` skill). In a repo with no
`design/ux.json` it skips; once that spec exists, preflight fails without a
current report, and a report written for another version counts as no report —
it is the one that would say PASS about screens this build does not contain.

Preflight owns the mechanical blockers. The review itself is a person, and three
rules survive every submission that went badly:

- **Attach a video of what changed.** A reviewer who has to hunt for the new
  behaviour finds something else instead.
- **Be relentlessly literal about what the app does**, in the review notes and
  in the listing, with no gap between the two. Never mislead — the rejections
  that cost a week started as copy that was technically true.
- **Do not argue with a reviewer.** Fix, resubmit, and when the circumstances
  genuinely warrant it — a factual misreading, a committed launch date — request
  a call or an expedited review instead of a longer reply.

Apple is answering one question: does the user end up happy. Every rule above is
downstream of that one, and so is the funnel — a release that clears preflight
into an onboarding nobody measured is done only in the mechanical sense. Run
`ship analytics onboarding` before you call it shipped.
