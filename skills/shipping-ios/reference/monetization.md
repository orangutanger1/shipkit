# Monetization

```bash
ship rc status
ship rc audit          # the paywall-breakage gate
ship price audit       # the paywall-shape gate
```

`ship rc audit` catches the four failures that ship a dead paywall: no offering
marked current, a current offering with zero packages, a RevenueCat bundle id
that disagrees with the build, and a missing entitlement. It runs inside
`ship preflight`.

That gate proves the paywall *renders*. It says nothing about whether the
paywall's shape can convert, which is a separate audit: `ship price audit`
checks the ladder against the edges that cost money regardless of storefront —
an annual tier exists, a weekly or monthly tier exists beside it, the yearly is
at or under `LADDER.annualUsd` ($49.99), the trial sits on the yearly and not on
the weekly, and a win-back offering exists without being marked current. It
consumes `auditLadder` from `src/lib/paywall.mjs` rather than restating those
thresholds, so there is one place to argue with them.

$49.99 is a ceiling, not a suggestion. In the EU the 14-day right of withdrawal
makes a refund essentially automatic for anything that is not usage-based, so a
yearly above it converts once and reverses later with the acquisition cost
already spent. `LADDER.monthlyUsd` ($14.99) and `LADDER.weeklyUsd` ($7.99) catch
the users who will not commit for a year; the standard shape is a seven-day
trial on the yearly and no trial on the weekly, because a trial on the weekly
cannibalises the yearly it should be qualifying for. At those prices the
per-territory table is not a rounding error — `ship price show|plan|apply` owns
it, and `apply` refuses to move any territory by more than 50% without
`--force`, because price changes are visible to existing subscribers and are not
casually reversible.

Paywall order, top to bottom: social proof, a headline about the outcome and not
the feature, a features block phrased as outcomes, price last. The number that
judges all of it is install → paid, scored by `CONVERSION`: 3% is the floor —
below it no amount of ASO or `ads.targetCpi` tuning pays for itself — ~5% is a
working app, 10%+ is a tuned one. `ship analytics onboarding --installs <n>
--paid <n>` prints which tier you are in and what that tier means to fix.

Use the `revenuecat` MCP server for anything conversational or mutating —
creating products, entitlements, offerings, paywalls. Use the CLI for gates.

Ship the paywall through RevenueCat's **remote** paywalls, so pricing, layout
and A/B tests move without an app review cycle; the queue is the reason a
paywall experiment otherwise costs a week per iteration. That is not licence to
serve a non-compliant one — remote or not, it is the screen Apple reads hardest.

The exit offer is the other half of the ladder, and it is a sequence rather than
a button. In-app "manage subscription" asks why first (preset reasons plus free
text — the only honest churn data you will ever get), then presents a discounted
save at around `LADDER.winbackUsd` ($24.99/year, optionally a lifetime, noting a
lifetime tier is awkward to explain in an acquisition), and only falls through to
the App Store subscription page on a no. Show the discount exclusively to
subscribers who are **not** already on the yearly; offered to a yearly
subscriber it is a giveaway, not a save. `ship price audit` fails a win-back
offering that is marked current, which is the same giveaway served to everyone.

Notifications follow the same asymmetry: they go to engaged users, keyed off
activity metadata, not to a list on a schedule. Waking a lapsed weekly
subscriber is work nobody pays you for.
