# Acquisition

```bash
ship ads status                       # also prints the exact login line when unconfigured
ship ads plan --locale en-US --top 15 --budget 10 --bid 0.55
ship ads plan --render                # rewrite campaign-plan.md from the plan on disk
ship ads snapshot                     # observed state: ids, statuses, bids, per-object spend
ship ads sync --dry-run               # the exact mutation set; nothing runs (refuses storefronts the app cannot serve)
ship ads report --level ad-group --from 2026-08-01
ship ads mine --apply --confirm       # negatives + promotions, evidence printed first
ship ads share                        # impression share per term: losing the auction, or never in it
ship ads popularity --genre utilities # Apple's top-500 search terms in the genre, week over week
```

Apple Ads credentials are **separate** from App Store Connect credentials.
`ship ads plan` needs none of them: it works from `aso/<locale>/scored.json`, so a
campaign plan can be prepared before any credential exists.

Five rules to know before touching a live account:

- **The plan is intent, the snapshot is state.** `sync` reconciles them by Apple's
  object ids, which it records into the plan. It refuses — and exits non-zero —
  rather than pause anything without `--prune`, or overwrite a value changed
  outside `ship` without `--force` (plan wins) or `--adopt` (account wins). Read
  the printed diff; it is the whole mutation set.
- **A plan with ids in it cannot be regenerated.** `plan` builds from
  `scored.json`, so replanning drops every hand-set bid, pruned ad group and
  non-ASO keyword — and the next `sync --force` then reverts the account to match.
  It refuses to overwrite a bound plan: `--render` refreshes `campaign-plan.md`
  alone, `--force` replans and keeps `campaign-plan.prev.json`. Never hand-edit
  `campaign-plan.md`; it is generated, and `--render` is the way to refresh it.
- **Budgets are campaign-level only.** Apple has no ad-group budget, so no ad group
  in a plan has one. One ad group per keyword buys creative control (its own Custom
  Product Page and bid), not budget isolation.
- **Bids come from the market.** The account's realised cost-per-tap, else
  `ads.seedBid`. Apple's $0.30 minimum loses every auction; `--bid` sets a
  market-clearing price without editing generated JSON.
- **The kill rule needs a sample, not just a bill.** `ship ads mine` negates only
  past `2 × ads.targetCpi` *and* past the tap count at which a keyword converting at
  `ads.baselineInstallRate` would have converted (6 taps by default). It prints the
  terms it is holding and why, and `--apply` requires `--confirm`.

`plan` and `sync` read the configured RevenueCat project. With no subscriptions and
no revenue they say so in the real numbers and label every threshold a research
cap: buying installs worth $0.00 is a decision, not a default.
