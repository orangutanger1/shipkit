# Screenshots

Screenshots carry more of the install decision than the rest of the page
combined, and the binding constraint is that the first image is often the only
one seen — it has to communicate the whole app alone, before a thumb moves.
Depth is what stops the scroll: a chip, a slider, a dialog lifted out past the
phone frame reads as a product rather than a slide, and colour that survives a
thumbnail beats a faithful capture of a white screen. `ship shots plan` measures
what is on disk, `ship shots validate` gates pixel sizes, and `ship shots
render` typesets the caption you wrote; none of the three has an opinion about
whether frame 1 says anything, so that judgement is yours and it is the
expensive one.

```bash
ship shots plan       # measure every image on disk, write .asc/screenshots.json
ship shots validate   # gate: wrong pixel size, empty group, >10 per group
ship shots upload     # one asc call per display type, fanning out across locales
```

`--locale` and `--display-type` take comma-separated lists and narrow `validate`
and `upload` identically, so a broken locale nobody is pushing cannot block the
ones that are. With no `--locale`, upload is asc's app-scoped fan-out over every
locale directory under `store/screenshots`; naming locales switches to the
per-locale path.

A repo with `store/figma-geometry.json` also renders those images:

```bash
ship shots capture               # web build headless, or Apple's live composites
ship shots render de-DE fr-FR    # composite raw + store/screenshot-captions.json
ship shots verify                # calibration + safety; run after any spec change
ship shots figma                 # has the design moved? (cheap — not the render endpoint)
ship shots upload --render --replace
```

Three things to know before touching this:

1. **`--render` and scope travel together.** Rendering one locale and then
   letting the app-scoped fan-out upload everything ships a stale locale beside
   a fresh one. `--render` runs both halves over one scope resolution; keep it
   that way.
2. **Re-rendered bytes are new bytes.** `--skip-existing` cannot skip them, so
   they append beside the attached set. Use `--replace` unless you mean to add.
3. **Figma's render endpoint is a daily quota.** The committed exports under
   `store/figma-export/` are build inputs in git, not a cache. `ship shots
   figma` checks for drift without spending quota; `--export` is the only thing
   that does, and a 429 keeps the committed copies.

`ship shots render` fails on a caption it cannot fit rather than clipping it,
and `ship shots verify` fails a caption-band render that touched a single pixel
outside the caption band. Read its numbers; do not assert the set is right
because the command exited 0 somewhere else.

Dimensions are read straight out of the PNG/JPEG header, never from the
filename and never from an image library. A file whose header cannot be parsed
measures as unreadable rather than as a guess: `plan` warns and prints
`unreadable` in the DIMENSIONS column, `validate` fails it as `?x?`. Treat that
warning as a corrupt or half-written export and re-render it — a truncated
upload is one of the failures Apple reports late.
