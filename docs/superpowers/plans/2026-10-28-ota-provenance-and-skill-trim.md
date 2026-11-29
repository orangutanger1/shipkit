# ship ota provenance + shipping-ios skill trim

Source: first-hand use on glovebox 2026-10-28 (an analytics-only OTA).
**Status: built 2026-10-29, all of A–F.** Open questions resolved with the proposed
defaults: untracked paths warn, `.asc/ota-log.json` is committed, `--rollback` built.

## Problems seen

1. `ship ota` never looks at git. The bundle is the working tree, so uncommitted or
   untracked-but-imported files ship silently. Checking "what changed since the last OTA"
   was done by hand.
2. Nothing links an update id to a commit. Glovebox keeps that by hand in its register.
3. ~2.5 min run; `expo export` is `inherit: true`, so hundreds of asset lines bury the one
   line that matters (`production serves update …`). No final summary line.
4. `eas-cli@x is now available` banner on every run.
5. No rollback command, while the skill says never hand-run `eas`.
6. Skill is 4,159 words loaded for a one-command task; the `tour`/supabase paragraph is
   another repo's rule.

## Changes (each its own commit, TDD against `test/ota-command.test.mjs`)

### A. Git gate — `src/commands/ota.mjs` `run()`, after the native verdict
- New `src/lib/git.mjs`: `gitState(dir)` → `{sha, dirty: string[], untracked: string[]}` via
  `git status --porcelain`, scoped to `cfg.paths.app` minus `ota.ignorePaths` (default empty;
  glovebox would set `research/ docs/ store/ tiktok/` in ship.config.json).
- Dirty tracked files → refuse with the list; `--allow-dirty` overrides (warns in red like `--force`).
- Untracked files → warn with the list, don't refuse (glovebox has many untracked dirs by design).
- No git repo → note and continue.
- `--check` also prints this, so the check answers "what would ship".

### B. Provenance
- Append ` (<short sha>)` to the eas message unless it already contains the sha; pass the
  full sha as `--message-b64` sibling `--commit` to the inner half.
- After `verifyServed`, append `{updateId, platform, branch, runtime, commit, message, at}` to
  `.asc/ota-log.json` (same dir as `native-lock.json`; committed by the repo, like the lock).
- Print "changed since last OTA": `git diff --stat <last log commit> HEAD -- <appDir>` when the
  log has a previous entry.

### C. Output
- `expo export`: `capture: true` unless `--verbose`; on failure print the last 20 lines.
- Final line from the outer half: `published <update id> · ios · production · runtime <v> · <sha>`
  (inner half writes the ids to stdout as one JSON line the outer half parses; or the outer
  half reads the new `.asc/ota-log.json` entry — simpler, prefer this).
- Set `EAS_NO_VERSION_CHECK=1` (verify the env name eas-cli honours first) in `exec.mjs` `eas()`.

### D. Post-publish hook
- `ota.after` in `schema/` + `ship.config.json`: optional string printed as a reminder, or
  `{run: "<cmd>"}` executed with `SHIP_OTA_ID`, `SHIP_OTA_COMMIT` in env. Glovebox would set the
  reminder: "add a register entry + DECISIONS line".

### E. Rollback
- `ship ota --rollback <updateId|previous>`: `eas update:republish --group <id>` under the same
  env:exec + `verifyServed` path; `previous` = second-to-last `.asc/ota-log.json` entry.
  Logged like a publish, message `rollback to <id>`.

### F. Skill (`skills/shipping-ios/SKILL.md`)
- Keep in SKILL.md: environment truth, first move, config, building and updating (+ "publish
  takes 2–3 min — run it in the background"), preflight, one-paragraph pointers to the rest.
- Move to `skills/shipping-ios/reference/`: choosing-what-to-build, store-listings,
  keyword-research, screenshots, funnel, monetization, acquisition. SKILL.md links each with
  "read when …".
- Drop the `tour`/supabase paragraph (belongs in tour's CLAUDE.md); replace with a generic
  "backend before OTA when response shapes change".
- Change "never hand-run eas" to name the exception until E lands, then point at `--rollback`.
- Target: SKILL.md under ~1,200 words.

## Order and size
A, B+C together (they share the log), F (docs only), D, E. A–C ≈ 1 session with tests;
F ≈ 30 min; D, E small each.

## Open questions (resolved: proposed defaults)
- Untracked files: warn (proposed) or refuse?
- Commit `.asc/ota-log.json` in app repos, or keep it local?
- Is E wanted, or is `eas update:republish` by hand fine?
