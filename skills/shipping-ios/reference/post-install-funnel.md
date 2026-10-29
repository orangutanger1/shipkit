# The post-install funnel

The listing, keyword and screenshot work stops at the install. `ship analytics funnel` ends at
impressions → page views → installs, which is where the money starts, not where
it lands. The stage after it has its own numbers, and they live in
`src/lib/paywall.mjs` as code rather than prose because they are contested
business rules: `ONBOARDING`, `CONVERSION`, `LADDER`.

`ship analytics diagnose` reads the whole chain at once — impressions, page
views, installs, paywall reach, deletions, sessions, paid, crashes — and names
one stage to work on. Two rules make it worth trusting:

- **The culprit is the earliest failing stage, not the worst one.** Every later
  stage is measured on the users an earlier one already lost, so a catastrophic
  paywall under a leaking product page is a number about nobody.
- **A stage with no data is `unknown`, never a pass.** It names the command that
  would answer it instead. Apple does not produce every report for every app.

Crash rate is judged before the funnel and outranks it: a crashing app fails
everything downstream as a symptom. That number is Apple's own `App Crashes`
report — no third-party SDK — and arrives with `ship analytics pull` alongside
the deletion rate and session counts. See `docs/apple-analytics-reports.md`.

```bash
ship analytics onboarding --file export.csv        # a PostHog-style funnel export
ship analytics onboarding --locale en-US           # or .asc/analytics/en-US-onboarding.json
ship analytics onboarding --installs 4200 --paid 190
```

Onboarding does exactly two jobs: convince the user they have a problem, then
convince them this app solves it. Anything on those screens doing neither is
drop-off you paid for. Sell the outcome, never the product — a feature tour
before the paywall is a paywall fewer people reach.

`ONBOARDING.minScreens`/`maxScreens` is a 10-15 band and deliberately not a
target. More screens qualify harder: fewer users arrive at the paywall, and the
ones who do arrive with higher intent. Fewer screens convert worse. So the count
is a trade you measure, and the finding worth acting on is an uninstrumented
funnel, which cannot be tuned in either direction.

`ONBOARDING.paywallReach` is the one hard gate at 75% — under that, the
onboarding has already capped total conversion at whatever fraction reaches the
paywall, times whatever the paywall can do. `ship analytics onboarding` prints
that as a failure row and names the single step losing the most users, which is
the screen to cut or rewrite first. `ONBOARDING.maxQuizScreens` caps the quiz at
four: a quiz feels productive to build and is the most common place a funnel
dies quietly. Images over text, social proof only where it is real, and every
screen defends its place in the reach number or it goes.

Do not clone a competitor's onboarding screen for screen. Apple rejects clones,
and an onboarding is the one part of a shipped app anyone can read in full for
free — which makes it the easiest thing in the category to beat rather than copy.
