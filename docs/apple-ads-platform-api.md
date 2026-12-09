# Apple Ads Platform API v1 — migration and backlog

Sources: [Apple Ads Platform API Preview Release Notes](https://ads.apple.com/adsdam/app-store/us/en_us/documents/api-preview-guide.pdf), July 2026;
the [Apple Ads Platform API reference](https://developer.apple.com/documentation/apple-ads-platform-api), read 2026-12-08.

Two separate things live in here. The **migration** had a date on it and is
**done** (2026-12-08). The **backlog** is new capability worth taking now that
a client exists.

## Cutover — done 2026-12-08

Every `ship ads` subcommand, `ship status`'s ads section and `ship portfolio`'s
spend probe now talk to v1 directly. `asc` is still used for exactly two
things, neither of which is a v5 API call: storing the credentials
(`asc ads auth login/status`) and minting the bearer token
(`asc ads auth token`). Nothing in shipkit calls a v5 endpoint any more.

| Where | v1 call |
| --- | --- |
| `lib/ads-client.mjs` lists | `POST campaigns/query`, `adgroups/query` (filter `campaignId`), `keywords/query` (filter `adGroupId`), `negative-keywords/query` (`campaignId` + `adGroupId IS_NULL`) |
| campaign / ad group writes | `POST campaigns`, `PUT campaigns/{id}`, `POST adgroups`, `PUT adgroups/{id}` |
| keyword writes | `POST keywords/bulk-create`, `keywords/bulk-update`, `negative-keywords/bulk-create` — all-or-nothing, per-item results checked |
| product-page binding | `POST product-pages/query` → find-or-create a `CUSTOM_PRODUCT_PAGE` creative → `ads/query` → pause any other enabled ad → create or re-enable the ad |
| reports | `POST reports/apps/{campaigns,adgroups,keywords,searchterms}/query` |
| `ship ads status` | `GET me`, `GET acls` (no `X-AP-Context`) |

Things the cutover had to add that v5 did implicitly:

- **A new ad group gets a default-product-page ad.** v1 serves nothing from an
  ad group without an ad (Apple's journey guide: "Create a Creative and an
  Ad"). `createAdGroup` reuses the account's `DEFAULT_PRODUCT_PAGE` creative for
  the app, or makes one, then creates the ad. Skipped when the plan binds a CPP.
- **One enabled ad per ad group.** Binding a CPP pauses the ad group's other
  enabled ads first; an ad's creative is immutable, so a new page is a new ad.
- **Keyword status reads as `ACTIVE`.** v1 says `ENABLED`; every synced plan on
  disk stamped `ACTIVE`. Reads are mapped back so the first post-cutover sync is
  not a diff on every keyword; writes map `ACTIVE` → `ENABLED`.
- **The token is reused for 20 minutes** instead of spawning `asc` per call; a
  401 forgets it.

Behaviour changes worth knowing:

- `ship ads mine` counts a search term's installs as **`tapInstalls`**. v1's
  `totalInstalls` adds view-through installs, which no search term earned, and
  the kill rule is a tap→install rate.
- Every report is asked in **`ORTZ`** (the account's timezone) — the
  search-term report accepts nothing else. v5 `mine` asked in UTC.
- `readAccount` joins report rows to objects **by id**, not by name, so a
  renamed ad group keeps its numbers.

## Status (September probe)

Verified live against a real ad account (org 23259140) on 2026-09-03, read-only.
Everything in the table below is an observed response, not a reading of the PDF —
the preview guide is wrong or incomplete in four places and they are marked.

| Fact | Evidence |
| --- | --- |
| Platform API v1 is live and usable today | `GET /v1/me` → `200 {"result":{"orgId":23259140,"userId":107265077}}` |
| Auth needs no new code | `asc ads auth token --confirm --output json` returns a bearer token from the stored profile. v5 and v1 take the same token, so shipkit does its own HTTP while handling **no private key and storing no credential**. |
| `X-AP-Context` accepts either spelling | `adAccountId=<id>` and `orgId=<id>` both returned `200`. The ad account id **is** the old org id. |
| `asc` 2.5.0 cannot reach v1 at all | `--path v1/me` → `Error: --path must start with v5/`; a full `https://api.ads.apple.com/...` URL → `Error: --path must be an Apple Ads v5 URL`. The raw passthrough is genuinely closed. |
| Campaign Management API v5 sunsets | **2027-01-26** |
| ~~The performance-report endpoint was not found~~ | Published since: `POST /v1/reports/apps/{campaigns,adgroups,keywords,searchterms}/query`. Verified live 2026-12-08 — see [the report grammar](#reports--verified-2026-12-08). |

### Reading the two error envelopes

The host serves two services, and which envelope comes back tells you which one
answered — this is the fastest way to tell a wrong path from a wrong body:

| Shape | Means |
| --- | --- |
| `{"result": …, "pagination": …}` | v1 answered |
| `{"error":{"code","details":[{code,message,info:{field}}]}}` | v1 rejected the body — `details[].info.field` names the offending key |
| `{"data":null,"pagination":null,"error":{"errors":[{messageCode,…}]}}` | the **legacy** service answered; the path is not a v1 path |
| `503` + nginx HTML | the path prefix is **not routed at all**. This is a typo in the path, *not* an outage — `ad-groups/query` 503s and `adgroups/query` works. |

## Done

- **`ship aso volume --file` accepts raw v1 payloads.** `normaliseVolume` in
  `src/commands/aso.mjs` unwraps `result` / `result.rows` and reads `text` and
  `searchTerm` keys, so a saved response from either popularity endpoint imports
  with no hand-editing. Covered by `test/aso.test.mjs`.
- **`ship aso volume --fetch` measures popularity over the network** (backlog 1,
  closed). `src/lib/aso-volume.mjs` + `v1Suggestions` in `ads-http.mjs`; one call
  per harvested candidate, `--max` caps the budget. Verified live against org
  23259140 on 2026-09-03: 70 candidates, 70 calls, 8 measured, 62 at the floor.
  See the endpoint's own grammar below — it does not obey the rules the other
  `/query` endpoints do.

### `POST /v1/suggestions/keywords/query` — verified grammar

```jsonc
{
  "filters": [
    { "field": "promotedObjectId",   "operator": "EQUALS", "value": ["6797103341"] },
    { "field": "promotedObjectType", "operator": "EQUALS", "value": ["APPSTORE_APP"] },
    { "field": "terms",              "operator": "IN",     "value": ["car care"] },
    { "field": "countriesOrRegions", "operator": "IN",     "value": ["US"] }
  ],
  "pagination": { "pageSize": 100, "offset": 0 }
}
```

Four things it does that no other v1 endpoint does, each of which cost a probe:

| Rule | Evidence |
| --- | --- |
| every `value` is an **array**, `EQUALS` included | a scalar returns `VALIDATION_ERROR` / `REQUEST_INVALID` **"Request body is not readable"**, which names no field. This is Jackson failing to bind, not a validator — it looks identical whatever you got wrong. |
| `promotedObjectId` + `promotedObjectType` are **required**, `EQUALS` only | omitting either → `REQUIRED_VALUE_FIELD filters.promotedObjectId`; `IN` → `Operator 'IN' is not supported for field 'promotedObjectId'` |
| the app must belong to **this** ad account | another publisher's adamId → `INVALID_INPUT adamId App not found or access denied` |
| `terms` takes an array and honours only the **first** entry | `["qqxzv wobble","instagram","car maintenance log"]` returned one row, for `qqxzv wobble`. Silently. One term per call is the contract. |

`countriesOrRegions` is optional and validated: `ZZ` → `INVALID_INPUT storefront`.
Omitting `terms` returns the account's whole suggestion universe (202 rows here),
which is backlog 5's seed source, not a demand reading.

**Popularity is 5-100, not 0-100, and 5 is also the "no data" sentinel.** Across
426 live rows nothing came back below 5; 36% came back at exactly 5, including
invented terms (`qqxzv` → 5). A real 5 and an unknown are indistinguishable, so
`volumeTerms` drops floor rows rather than recording them — writing them would
flatten every long-tail candidate onto one value and hand the ranking to
competition alone, which is the failure `aso.mjs`'s header comment names.

**Popularity is seed-relative.** `car care` reads **26** as its own seed and
**14** inside `carfax`'s expansion. The expansion rows are therefore not
interchangeable with a direct reading, and `collectPopularity` reads only the row
matching the term it asked about — reusing an expansion row to save a call would
put two scales in one column. This is why the command is N calls, not fewer.

Concurrency is fine: fifteen parallel calls answered in 929ms, against ~620ms
each serially. `collectPopularity` runs batches of five.

## Reports — verified 2026-12-08

```jsonc
// POST https://api.ads.apple.com/v1/reports/apps/keywords/query
{
  "timeRange":  { "start": "2026-08-20", "end": "2026-10-15", "timeZone": "ORTZ" },
  "filters":    [{ "field": "campaignId", "operator": "EQUALS", "value": "2144514548" }],
  "sorting":    [{ "field": "localSpend", "order": "DESC" }],
  "pagination": { "offset": 0, "pageSize": 1000 }
}
// → { "result": { "rows": [ { "metadata": {…}, "totalMetrics": {…} } ] },
//     "pagination": { "offset": 0, "pageSize": 2, "totalCount": 3 } }
```

| Rule | Evidence |
| --- | --- |
| rows are `result.rows`, **not** a bare `result` array like `/query` | live; an account with no spend in the window answers `"result": {}` |
| each row is `{metadata, totalMetrics}` (+ `insights` on keywords) | live. No `granularity` in the request → no `granularMetrics`, totals only |
| every level but campaign **requires** `campaignId EQUALS` | keywords without one → `INVALID_VALUE_FIELD campaignId filter is required for KEYWORD reports when promotedObjectType is APPS` |
| `campaignId` value may be a string or a number | both returned 200 |
| campaign/ad-group metadata names the object `id`/`name`; keywords `id`/`text`/`matchType`/`adGroupId`; search terms nest `keyword: {…}` and `adGroup: {name}` | live |
| `searchTermText` is `null` on `searchTermSource: TARGETED` rows | live — they are dropped as nothing to mine |
| metrics: `localSpend {amount, currency}` (amount a string), `impressions`, `taps`, `ttr`, `cpt`, `tapInstalls`, `totalInstalls` (= tap + view), `viewInstalls`, `tapNewDownloads`, … | live |
| `sorting` items are `{field, order}` — not v5's `sortOrder` | Apple's reference examples |
| search-term reports: `ORTZ` only, no `HOURLY`, hide terms under 10 impressions/day | Apple's reference |

Times inside report metadata are in the account's zone (`startTime
2026-08-23T00:00:00.000` for a campaign `/query` reports as `07:00` UTC).

## Write grammar — from Apple's reference, 2026-12-08

Not probed live: a probe would spend or change a real account. Each is pinned
in `test/fixtures/apple-ads.mjs` and the ads tests.

| Call | Body |
| --- | --- |
| `POST /v1/campaigns` | `{name, promotedObjectId, promotedObjectType: APPSTORE_APP, dailyBudget: {value: {amount, currency}}, targeting: {countryOrRegion: {include}, supplyPlacement: {include}}, bidStrategy: {bidStrategyType: MANUAL_CPT, bidStrategyGoal: TAP}, billingEvent: TAPS, startTime?, endTime?, status}` — `bidStrategy` type and goal are **required** |
| `PUT /v1/campaigns/{id}` | only the fields to change; promoted object is immutable. shipkit sends name, budget, geo, status, endTime — never placement (a narrowed Maps placement cannot be widened) |
| `POST /v1/adgroups` | `{name, campaignId, pricingModel: CPT, bidStrategy: {bid, bidStrategyType: MANUAL_CPT, bidStrategyGoal: TAP}, startTime, …}` — **`pricingModel` is required**, contradicting the September note that it was gone |
| `PUT /v1/adgroups/{id}` | partial; `{status: PAUSED}` pauses |
| `POST /v1/keywords/bulk-create` | `{items: [{correlationId, data: {adGroupId, text, matchType, bid}}]}` → `{result: [{correlationId, operation, success, result}]}` |
| `POST /v1/keywords/bulk-update` | `{items: [{correlationId, data: {id, bid?, status?}}]}` — only bid and status change |
| `POST /v1/negative-keywords/bulk-create` | `{items: [{correlationId, data: {campaignId, text, matchType, status}}]}` — campaign-level: omit `adGroupId` |
| `POST /v1/creatives` | `{name, creativeType, creativeSpec: {}, destination: {destinationType: APP_STORE_PRODUCT_PAGE, parameters: {adamId, productPageId?}}}` |
| `POST /v1/ads` / `PUT /v1/ads/{id}` | `{name, adGroupId, creativeId, status}`; `adGroupId` and `creativeId` immutable |

Write times are sent as v1 reads them back: UTC, `YYYY-MM-DDTHH:MM:SS.sss`, no zone.

## Migration — the September map (kept for the evidence)

### Verified request grammar

```jsonc
// POST https://api.ads.apple.com/v1/<resource>/query
{
  "filters":    [{ "field": "campaignId", "operator": "EQUALS", "value": 2144514548 }],
  "pagination": { "pageSize": 2, "offset": 0 }
}
```

- the key is **`value`** (singular), not `values` — `values` is rejected outright;
- `campaignId` **must** use `EQUALS`; `IN` is refused with
  `campaignId condition must use EQUALS operator`;
- pagination is **`{pageSize, offset}`** — `limit`, `size` and `maxResults` are all rejected;
- the response echoes `pagination` back, so paging is offset arithmetic over `pageSize`;
- `result` is a **bare array** for every `query` endpoint, not `{rows: […]}`.

Note that `/v1/suggestions/keywords/query` breaks the first rule: there `value` is
always an array, even under `EQUALS`. Do not generalise either grammar onto the
other — see [its own section](#post-v1suggestionskeywordsquery--verified-grammar).

### Structural changes that hit code we already have

| Where | v5 today | v1 (verified) |
| --- | --- | --- |
| base URL | `api.searchads.apple.com/api/v5/` | `api.ads.apple.com/v1/` |
| context header | `X-AP-Context: orgId=…` | `adAccountId=…` (the same number) |
| `ads.mjs` `orgOf`/`requireOrg` | `ads.orgId`, `ASC_ADS_ORG_ID` | `adAccountId`; the old `parentOrgId` becomes `orgId` |
| response envelope | `data` | `result` (bare array on `query`) + sibling `pagination` |
| list/find | `POST …/find`, `conditions`, `orderBy` | `POST …/query`, `filters`, `sorting` — see the grammar above |
| **ad group path** | `ad-groups` | **`adgroups`** — no hyphen. *The preview guide is wrong here; the hyphenated path 503s.* |
| hierarchy | parent ids in the path | flat top-level resources, parent id as a `filters` entry |
| campaign geo + placement | `countriesOrRegions`, `supplySources` | **`targeting: {countryOrRegion: {include: […]}, supplyPlacement: {include: […]}}`**. *Not mentioned in the preview guide at all; found by reading a live campaign.* |
| campaign budget | `dailyBudgetAmount: {amount, currency}` | **`dailyBudget: {value: {amount, currency}}`** — one level deeper than the guide states. Lifetime budget is gone. |
| ad group bid | `defaultBidAmount` | `bidStrategy: {bid: {amount, currency}, bidStrategyGoal: "TAP", bidStrategyType: "MANUAL_CPT"}` |
| keyword bid | `bidAmount` | plain **`bid`: {amount, currency}** — not `bidStrategy.bid`, which is the ad-group spelling |
| campaign app | `adamId` | `promotedObjectId` (string) + `promotedObjectType: "APPSTORE_APP"`, immutable after create |
| `adGroupBody` | `pricingModel: 'CPC'` | no `pricingModel`; `bidStrategyType: MANUAL_CPT` carries it |
| `updateKeywords` | keyword `status: 'ACTIVE'` | `'ENABLED'` (same for negative keywords) |
| `bindProductPage` | ad body carries `creativeType` + `productPageId` | create a **Creative** first, ad references `creativeId`. Live creative shape: `{creativeType: "DEFAULT_PRODUCT_PAGE", destination: {destinationType: "APP_STORE_PRODUCT_PAGE", parameters: {adamId}, url}}` |
| `lib/cpp.mjs:15-17` | `/v5/apps/{adamId}/product-pages`, joined **by name** | `POST /v1/product-pages/query` returns a real `productPageId`; creatives take it in `destination.parameters` |
| `reportRows`/`totalsOf` | `res.data.reportingDataResponse.row` | `result.rows[].{metadata, totalMetrics}` — see [Reports](#reports--verified-2026-12-08) |

New fields worth reading that v5 never returned: `deleted`, `displayStatus`,
`systemStatus`, `systemStatusLimitingReasons` (backlog 6), `paymentModel`,
`regulationResponses`, and `automatedKeywordsRequired` on ad groups.
Times come back as `2026-08-23T18:28:09.044` — **no trailing `Z`**, so
`parseAppleTime` must not assume one.

Also deprecated: ad group `cpaCap` (we never emitted it) and lifetime budget.
`automatedKeywordsOptIn` survives.

Report-shape constraints from the preview guide — now confirmed, see
[Reports](#reports--verified-2026-12-08):

- all report types except campaign-level require a `campaignId` filter (verified live);
- ad-group-scoped keyword/search-term reports are gone as endpoints — narrow with an `adGroupId` filter instead;
- search-term reports: ORTZ only, no `HOURLY`, restricted `groupBy`.

## Backlog — new capability, in the order worth taking

### 1. Real popularity into `aso volume` — **done**, see above.

### 2. Eligibility preflight before `ads sync` — **done**: a gate inside sync

Verified live 2026-12-08 (read-only), `POST /v1/eligibilities/apps/query` with
`filters: [{field: adamId, operator: EQUALS, value: <number>}]` (no filter →
`INVALID_ADAM_ID`). Answer: a bare `result` array, one row per supply placement ×
storefront × device class:

```json
{"adamId": 6797103341, "supplyPlacement": "APPSTORE_TODAY_TAB", "supplySource": "APPSTORE",
 "minAge": 18, "state": "INELIGIBLE", "countryOrRegion": "DE", "deviceClass": "IPAD"}
```

- **There is no `reasons` array**, despite the preview guide. Only `state`.
- A storefront the app is not offered in has **no rows**. Glovebox got 728 rows
  over 91 storefronts; 105 were INELIGIBLE, every one of them iPad × Today tab.

`ads sync` now asks before its first write. A planned (not paused) campaign
whose storefront × placement has no ELIGIBLE row on either device class
refuses the sync with a table of the bad pairs. `--dry-run` refuses the same
way, so it still predicts the real run. `--skip-eligibility` overrides the
check. If the check itself fails, sync only warns.

### 3. Impression share — **done**: `ship ads share`

Verified live 2026-12-08 (read-only), `POST /v1/insights/apps/impression-share/query`.
v5 made this an async custom report (create → poll → fetch), which is why shipkit
never read it. v1 answers it in one call:

```jsonc
{ "timeRange": { "start": "2026-08-23", "end": "2026-09-19", "granularity": "WEEKLY_SUN_SAT" },
  "filters": [{ "field": "promotedObjectId", "operator": "IN", "value": [6797103341] }],
  "pagination": { "offset": 0, "pageSize": 1000 } }
// → { "result": { "rows": [ { "week": "2026-09-13", "searchTerm": "mechanic", "countryOrRegion": "US",
//       "promotedObjectId": 6797103341, "appName": "Wrenchy: Car Service Log", "rank": 6,
//       "searchPopularity1to5": 3, "lowImpressionShare": 0.02, "highImpressionShare": 0.02 } ] },
//     "pagination": { "totalCount": 54 } }
```

| Rule | Evidence |
| --- | --- |
| `timeRange.granularity` is required: `DAILY` or `WEEKLY_SUN_SAT` | `WEEKLY` → allowed values listed |
| max range: **28 days** weekly, **30 days** daily | `LIMIT_EXCEEDED_FIELD` |
| filters: `promotedObjectId` (**`IN` only**), `countryOrRegion`, `searchTerm` | `campaignId`, `adamId`, slot fields → `not a recognized field` |
| **no `FIRST_SLOT` / `ALL_SLOTS` split**, despite the preview guide | top-level `slot` → `REQUEST_UNRECOGNIZED_PROPERTY` |
| shares are fractions, as a low–high band; `rank` is `null` when you never showed | live |
| no campaign scoping: one row per search term × storefront × period | live |

`ship ads share` reads the last four complete weeks for the app in
`ship.config.json` (`--to` moves the window back, `--country` narrows it). For
each term it shows the latest band, the average share, your rank and the
popularity tier. It marks a term **losing** when the share is under 10% (you
enter the auction and lose it: a bid question) and **not shown** when the rank
is null and the share is 0 (you are not entering at all: bid floor, budget or
relevance). This answers the question `ads report`'s "spent with zero
installs" warning could not, and that warning now points at it.

### 4. Bulk keyword writes in `ads sync` — **done** in the cutover

Keyword and negative writes go through `bulk-create`/`bulk-update` with a
`correlationId` per item. `allowPartialSuccess` is deliberately left off: a
refused item fails the batch, and the error names each refusal.

### 5. Search term popularity as a seed source — **done**: `ship ads popularity`

Verified live 2026-12-08 (read-only):

```jsonc
// POST https://api.ads.apple.com/v1/insights/apps/search-term-popularity/query
{
  "timeRange":  { "start": "2026-11-22", "end": "2026-12-05", "granularity": "WEEKLY_SUN_SAT" },
  "filters":    [{ "field": "genre", "operator": "EQUALS", "value": "PRODUCTIVITY_UTILITIES" },
                 { "field": "countryOrRegion", "operator": "EQUALS", "value": "US" },
                 { "field": "searchTerm", "operator": "CONTAINS", "value": "car" }],
  "pagination": { "offset": 0, "pageSize": 500 }
}
// → { "result": { "rows": [ { "week": "2026-11-29", "countryOrRegion": "US",
//       "genre": "PRODUCTIVITY_UTILITIES", "searchTerm": "apple carplay", "rankInGenre": 106,
//       "searchPopularityInGenre": 75, "searchPopularity1to100": 68, "searchPopularity1to5": 4 } ] } }
```

| Rule | Evidence |
| --- | --- |
| `timeRange` is required, and `granularity` goes **inside** it | top-level `granularity` → `REQUEST_UNRECOGNIZED_PROPERTY` |
| `genre` is Apple Ads' own enum, not an App Store category id | `6002` → `Invalid genre value`, with the 15 allowed values listed |
| the board is the **top 500** per genre × storefront | offset 500 answers no rows |
| `searchTerm CONTAINS` filters within that 500 (substring: `car` matches `card`) | live |
| `countryOrRegion IN [...]` answers **zero rows** — one storefront per call | live |
| page size up to 500; MONTHLY rows carry `month: "YYYY-MM"`, weekly `week: <Sunday>` | live |

So it is a genre leaderboard, **not** a per-term oracle: `oil change` and
`maintenance` were both absent from PRODUCTIVITY_UTILITIES · US. What shipkit
does with it:

- `ship ads popularity` prints the board for the last two complete weeks (or
  `--monthly` months), with each term's rank change and new entrants.
  `--genre` defaults to `ads.genre`; App Store names fold in (`utilities` →
  `PRODUCTIVITY_UTILITIES`).
- `--contains <stem> --seeds` prints the matching terms as one comma list for
  `ship aso harvest --seeds`, which finds the long tail from those heads.

### 6. Campaign health in `ship status` — **done**

Verified live 2026-12-08 on campaigns and ad groups:

| Field | Values seen |
| --- | --- |
| `systemStatus` | `RUNNING`, `NOT_RUNNING` |
| `systemStatusReasons` | why one is not running: `PAUSED_BY_USER` |
| `systemStatusLimitingReasons` | what throttles one that runs (empty on this account) |
| `displayStatus` | `PAUSED`; ad groups under a paused campaign: `CAMPAIGN_ON_HOLD` |

`ship status --section ads` adds a `serving` line, e.g.
`0/4 running · stopped: PAUSED_BY_USER ×4`, and names each running campaign that
has limiting reasons. The per-storefront detail the preview guide promised
"later" is still not there; the eligibility gate (backlog 2) covers the
storefront half before a sync.

### 7. Attribution loop (needs app-side work)

AdServices payloads carry `keywordId` and `adId`, joinable against keyword- and
ad-level reports for true cost-per-install per keyword. Requires client-side token
capture, so at most `templates/app/` ships the snippet — shipkit is a CLI.

## Explicitly out of scope

- **Ads on Apple Maps** / `BUSINESS_BRAND` — wrong surface. Note that an ad account
  is provisioned for exactly one surface (`APPSTORE_APP_MANUAL` vs
  `BUSINESS_BRAND_MANUAL`) and cannot be repurposed.
- **`/v1/shared-budgets`** (replaces budget orders) — Apple Ads Advanced on monthly
  invoicing only; irrelevant at a $10/day budget.
- **Ad account creation**, **advertiser resources / delegations** — one-time console work.
- **Assets API** — we never read asset URLs. Relevant only because app- and
  product-page locale endpoints now return bare `assetId`s instead of full objects.
- **Client libraries** (Swift/Python/Java/Node.js, open source, Summer 2026) — a
  Node.js client would remove the need to hand-roll HTTP, but pulls a dependency
  into a repo whose `package.json` currently has `"dependencies": {}`. Evaluate when
  it exists; the direct-`fetch` path is small enough that the dependency has to earn
  its place.
