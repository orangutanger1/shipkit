# Keyword research

Two complementary sources, for an app that already exists (pre-repo research is
`ship scout`, in `choosing-what-to-build.md`):

- **`ship aso`** — live App Store autocomplete harvest plus top-10 competition
  scoring. No subscription, works from Linux. Produces an `opportunity` score
  (0-100) weighting weak incumbents, low review moat, and few exact-title matches.
- **`astro` MCP** — rank tracking over time, keyword popularity/difficulty,
  competitor keyword extraction. Requires the Astro macOS app plus an SSH tunnel
  (see `shipkit/mcp/README.md`). Use it to check whether shipped keywords moved.

```bash
ship aso harvest --locale en-US --seeds "car maintenance,oil change"
ship aso score --locale en-US
ship aso suggest --locale en-US      # proposed 100-char field + diff, writes nothing
ship aso apply --locale en-US        # writes it into the staged listing
ship aso competitors --locale en-US
```

Seeds from Apple's own leaderboard: `ship ads popularity` lists the top 500
search terms in your genre and storefront, week over week (needs Apple Ads
credentials, spends nothing). It is a head-term board — a long-tail phrase is
usually absent — so use `--contains` with a short stem and feed the result to
harvest, which finds the long tail from there:

```bash
ship ads popularity --genre utilities                    # who is rising in your genre
ship aso harvest --seeds "$(ship ads popularity --genre utilities --contains car --seeds)"
```

Research first, listing second, ads third. Ads bid on terms the listing already
ranks for; bidding on terms your metadata ignores pays Apple to fix your ASO.
