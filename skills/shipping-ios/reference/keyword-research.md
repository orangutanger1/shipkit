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

Research first, listing second, ads third. Ads bid on terms the listing already
ranks for; bidding on terms your metadata ignores pays Apple to fix your ASO.
