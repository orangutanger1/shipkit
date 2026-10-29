# Store listings

Listings are authored in `store/staged/<locale>.json` — one human-editable file
per locale, with an optional `notes` block recording why each keyword was chosen.
`ship meta stage` expands those into the canonical tree `asc` consumes
(`store/app-info/<locale>.json` + `store/version/<v>/<locale>.json`).

**Never hand-edit the canonical tree.** It is generated; `stage` overwrites it.

```bash
ship meta lint                 # offline: length limits, ", " in keywords, dupes, wasted slots
ship meta pull                 # seed staged files from what is live in ASC
ship meta migrate              # auto-detects localizations/ + app-info-localizations/
ship meta apply                # gated deploy
ship meta keywords en-US       # per-term char cost, headroom, wasted slots
```

Two rules the linter enforces because they silently cost ranking:

- No space after commas in `keywords`. `"a, b"` wastes one indexed character per term.
- Terms already in `name` or `subtitle` are indexed anyway; repeating them in
  `keywords` burns slots for nothing.

**What converts, in descending order of weight: screenshots, reviews, name and
subtitle, icon.** That ordering is where the day goes. Screenshots carry the
install decision and get their own file, `screenshots.md`. Reviews are a threshold rather
than a gradient — having none is not a negative signal, a rating under about
four stars is, and once a version sits under four the honest fix is a rating
reset in the next update, not more prompts stacked on the old average. The icon
matters least early; a day spent on the icon is a day not spent on frame 1.

Name and subtitle are the exception that looks like a contradiction: almost
nobody reads them, and they are still the substrate everything else ranks on.
Apple indexes the two as one pool, which is why `ship meta lint` warns on any
keyword already covered by `name` or `subtitle` — and why the same word must not
appear in both halves of that pool either. Repetition inside it buys nothing.
`ship meta keywords <locale>` prices every term in characters so the trade is
visible before it ships, and `ship aso competitors --locale en-US` shows what
the category leaders actually index: the same handful of generic words, each
spent exactly once.

`ship meta apply` runs `asc metadata apply` **twice** on purpose. The first pass
creates empty localizations and reports "entity with locale already exists"; the
second fills them. Only second-pass failures are real. It also refuses to run
unless the ASC version state is one of `READY_FOR_SALE`, `PREPARE_FOR_SUBMISSION`,
`DEVELOPER_REJECTED`, `REJECTED` — pushing metadata during review is rejected by Apple.
