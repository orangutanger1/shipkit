# Choosing what to build

`ship scout` is the research pass that happens before a repo exists. It reads
public storefront data only and writes under `./scout/`.

```bash
ship scout terms "car maintenance" "service log"   # sweep + score a category
ship scout brief "car maintenance log"             # go/no-go on one term
ship scout names "glovebox"                        # is the brand word taken?
ship scout new car-maintenance-log --from …        # scaffold the repo
```

**Read this before generating ideas.** Models are near-deterministic, so every
developer who asks one for high-volume low-competition terms, then an app idea,
then a name, converges on the same app — a term can return a page of
near-identical apps released within a month of each other, pitching the same
angle, with nobody having copied anybody. The output of a popular process is a
crowded market.

Three concrete rules follow, all enforced by the tool:

1. **Weak incumbents are not automatically a gap.** `ship scout terms` sorts by
   `viability` = `opportunity × (1 − saturation/100)`, not by `opportunity`. The
   `sat` and `clones` columns say whether the weakness is a decade-old category
   nobody served or a stampede that started three weeks ago. `ship scout brief`
   fails the `clones` gate when more than two of the top ten are titled after
   the term, shipped inside a year, and still under 25 ratings — that is not a
   competitor, it is your unbuilt app, already built. On a NO-GO the next step
   is a different term. `--max-clones` moves the threshold; it does not move the
   storefront.
2. **The obvious differentiator is already taken.** Every brief prints
   *Positioning already taken*, mined from the incumbents' own descriptions.
   "Private, offline, no account" scored 6/10, 1/10 and 4/10 on the live
   `car maintenance log` page — the angle Glovebox launched on was the category
   norm. Anything at 40% or higher is table stakes; differentiation has to be
   something not on that table, and it survives into the staged listing as
   `notes.evidence.claimsAlreadyTaken`.
3. **Name it against the storefront, not against the metaphor.** The first
   metaphor a model produces for a car app is `glovebox`, which is exactly why
   eleven live apps already use the word. `ship scout names` queries the brand
   word on its own — a category sweep never surfaces a collision that lives in
   somebody's title suffix.

Four rules the tool cannot enforce, so they are yours:

- **Seed the sweep from something a model would not say.** Seeds decide
  everything downstream, and a model asked for "app ideas in a category" emits
  the same list to everyone who asks. Seed from what you personally know, from
  1-star reviews of a specific incumbent, from a forum thread, from a workflow
  you actually perform. `ship scout terms` accepts many seeds; the sweep is only
  as unique as they are.
- **Confirm the market with a source that is not a keyword tool.** A term can
  clear every gate and still be a category nobody pays for. `ship scout brief`
  reads whether the leaders sell in-app for exactly that reason and says so when
  no evidence of a payer exists.
- **Sell into a core human desire.** Health, addiction, appearance, faith,
  mental health, money, food, intimacy, learning — the categories where the
  outcome is worth handing a card to a stranger. `ship scout brief` can prove
  that the leaders sell in-app; it cannot prove anyone wants the outcome badly
  enough to buy. A term that clears every gate in a category nobody aches about
  is a term you will fund with ads forever.
- **iOS only until there is traction, and keep shipping after launch.** A second
  platform before the first one converts is marketing effort spent on
  engineering instead. Launch is where the work starts, because retention is
  revenue and the friction that costs retention is inside the app, not in the
  funnel — instrument both (see `post-install-funnel.md`). `ship portfolio`
  prices the alternative: under $10/mo, older than 90 days, no release in 60 is
  a sunset candidate, and an app that stopped shipping arrives there on its own.
