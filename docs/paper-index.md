# Paper-index keeper — qREV, qDEFI, qDUO (Barbell), qTRI (Triens), qAI

**Status: rules-only reference levels. No vault, no capital.**
Nothing here moves money and nothing here is a product. A series becomes
a real track record only once an owner decision anchors an inception date for
it (`keeper/rulebooks/{index}.json`, field `inception`, is `null` until then).
qREV and qDEFI have theirs, anchored 2026-09-16; Barbell (ticker qDUO) and
Triens (ticker qTRI) have theirs, anchored 2026-09-22
(`trackrecord/decisions/2026-09-22-{barbell,triens}-paper-inception.md`).
The two tickers were decided after the first mark, so the genesis lines of
2026-09-22 carry the names "Barbell"/"Triens" as their index label and later
lines carry the tickers; a series is identified by its file. Before an index
has an inception it is exactly what
`docs/track-record-spec.md` §6 calls a dry run for the operating record: the
recording pipeline built and running before the thing it would record.

Four independent series, same posture as the operating record (spec §8):
`trackrecord/record-{qrev,qdefi,barbell,triens}.jsonl`, each hash-chained and
(once an inception decision exists) anchored on GIWA Sepolia — never
concatenated with each other or with the operating record.

## What the series is

A daily level, genesis 100 on the day the series starts, computed by
re-running the index's own reconstitution and mark-to-market rules against
live market data. It is the same idea as `keeper/update-nav.mjs` (the qX20
NAV keeper) — model book, marked daily, reconstituted on a fixed cadence —
but with no on-chain vault to post a NAV to: the record IS the product at
this stage.

**Weights on a record line (qREV, qDEFI, qAI).** A member's `weight` is its
book weight: units x price over the book's value at the line's prices, to four
decimals. A reconstitution line also carries `targetWeight`, the weighting
rule's output before the tolerance step; for qAI, `cashTargetWeight` sits
beside `cashWeight` in the same way. Mark-to-market lines carry no target. The
reconstitution lines of 2026-10-01 were written before `targetWeight` existed
and carry the target in `weight`.

## Files

| File | What it is |
|---|---|
| `keeper/rulebooks/qrev.json` | Every qREV parameter as data: universe, eligibility gates, ranking, weighting, issuance definition, reconstitution cadence, tolerance, hysteresis. Mirrors `quadrix/docs/methodology/value-capture.md` with the 2026-09-15 owner decisions applied. |
| `keeper/rulebooks/qdefi.json` | Same, for qDEFI, mirroring `quadrix/docs/methodology/qdefi.md`. |
| `keeper/rulebooks/barbell.json` | Every Barbell parameter as data: two sleeves (BTC 60 / working capital 40), quarterly reset, tolerance, the working-capital definition and its paper proxy. `inception: null` — not in force. |
| `keeper/rulebooks/qai.json` | Same, for qAI, mirroring `quadrix/docs/methodology/qai.md` (a draft). Carries the disclosure table — bucket, origin chain, holdability per symbol — copied from `docs/research/ai/ai-bucket-map.csv` joined to `ai-universe.csv`. `inception: null` — not in force. |
| `keeper/rulebooks/qai-exclusions.json` | qAI's named §3 exclusions with the reason for each: stablecoin / wrapped / staking-and-subnet-derivative / memecoin tag rules, plus the named symbols (SN0 and the `SN<n>` subnet pattern, and the superseded listings RNDR and AGIX). |
| `keeper/rulebooks/triens.json` | Same, for Triens: three sleeves (BTC 30 / working capital 40 / Quality 30), the Quality screen including the issuance gate, the empty-seat rule. `inception: null` — not in force. |
| `keeper/working-capital.mjs` | The working-capital proxy: the FRED DTB3 series (a live read or a saved copy), parse, carry-forward and daily accrual. |
| `keeper/wc-snapshot/fred-dtb3.json` | The committed copy of FRED DTB3, refreshed from a live read; used when no live read works. |
| `keeper/rulebooks/qrev-protocol-map.json` | The manual protocol-slug → symbol table qREV's rulebook requires (§1: "automatic name-matching is not used"). Copied from the application repository, 2026-09-15 snapshot; four rows added by decision `2026-12-30-primary-source-inputs` (AERO's two new adapters, UNI's v2 and v4). |
| `keeper/rulebooks/listing-successions.json` | The closed list of the tokens for which a decision counts the date of a previous CoinGecko listing in the listing-age proxy; today AERO alone (decision `2026-12-30-primary-source-inputs`). A reconstitution line names each candidate counted this way in `sources`, as `listingPredecessors` (under `categoryUniverse` for qDEFI, `defillama` for qREV and Triens). |
| `keeper/supply/registry.json`, `keeper/supply/supply-weekly.json`, `keeper/supply/supply-current.json`, `keeper/supply/README.md` | The on-chain token-supply registry qREV's issuance calculation reads, plus its own README describing how it was built and its known gaps. Copied from the application repository, 2026-09-15 snapshot. Decision `2026-12-30-primary-source-inputs` changed the entries of AERO and SKY, replaced SKY's weekly series, continued the weekly points of twelve names from 2026-09-20 to 2026-12-27 and added those of CAKE from 2025-12-28. |
| `keeper/paper-index.mjs` | The keeper itself. `node keeper/paper-index.mjs --index qrev\|qdefi\|barbell\|triens\|qx20 [--dry-run] [--anchor]`. |
| `keeper/cache/` | Raw API response cache (gitignored). |
| `keeper/dryrun/` | Local dry-run output — state/record/anchor files with the same shape as production but never written to `trackrecord/` (gitignored going forward; the 2026-09-15 demonstration run in this directory is force-added once for review). |
| `.github/workflows/paper-index.yml` | Daily at 00:25 UTC for qREV, qDEFI and the qX20 basket mark, plus manual dispatch. The Barbell and Triens steps are present but **disabled (`if: false`)** — they go live only after their inception decisions are anchored. One job, one `keeper-key` concurrency group: every step signs with the same key. |

## The rule set as implemented

### qREV (Revenue Index)

- **Universe**: protocol tokens with a DefiLlama `dailyHoldersRevenue`
  adapter (per the manual map), plus chain-native tokens whose trailing-12m
  burn/buyback revenue exceeds the value of new issuance over the same
  window (`netBurn12m > 0`) — a token failing this test is excluded from the
  universe outright, not merely down-weighted.
- **Eligibility**: circulating market cap ≥ $150M, 24h volume ≥ $10M,
  holder revenue positive for 6 consecutive 30-day buckets and ≥ $1M
  trailing-12m, listing age ≥ 365 days (CoinGecko `ath_date`/`atl_date`
  proxy, earliest of the two), value-trap filter (`hr30 ≥ 0.25 × hr12m/12`).
  For chain tokens every one of these is evaluated on the **net-of-issuance**
  figure, not gross — matching `qrev-backtest.py`'s `NET_OF_ISSUANCE='chains'`
  mode, which nets `hr1y`/`hr30` before every downstream gate.
- **Ranking**: P/HR = market cap ÷ trailing-12m holder revenue, ascending
  (cheapest first). N = 10. Rank buffer: incumbents kept while rank ≤ 13,
  outsiders forced in only at rank ≤ 8.
- **Exit hysteresis**: an incumbent that fails a gate, or falls outside the
  exit rank, gets one further quarter (flagged `onNotice`) before it is
  actually removed — removal requires two consecutive failures.
- **Weighting**: weight ∝ max(netRevenue, floor), where netRevenue =
  trailing-12m holder revenue − trailing-12m issuance value (chain tokens:
  already net by construction), and floor = 2% of the sum of *positive* net
  revenues in the basket. If every member's net revenue is ≤ 0, the whole
  basket falls back to gross-revenue weighting for that quarter only.
- **Issuance**: on-chain circulating supply now (live CoinGecko) minus
  circulating supply ~365 days ago. The 365-days-ago figure comes from
  `keeper/supply/supply-weekly.json` when a data point exists within 10 days
  of the target date (`issuanceSource: "onchain-registry"`); otherwise from
  CoinGecko's `/coins/{id}/history` endpoint, using market_cap ÷ price at
  that date as the supply proxy — the same proxy `qrev-backtest.py` itself
  uses for its own point-in-time snapshots (`issuanceSource: "coingecko"`).
  A symbol whose registry entry says `census_status: "incomplete"` is not read
  from the registry at all (fixed 2026-09-22): its census was never finished,
  so the series would measure zero issuance. It takes the CoinGecko fallback
  and the record row says so.
  **From branch `keeper/source-reconciliation` (owner 2026-09-29, decision
  draft `2026-09-29-source-reconciliation`, not yet in force):** the fallback
  reads BOTH market-data sources — CoinGecko as above, and CoinMarketCap's
  `circulatingSupply` today (data-api listing) against its historical listing
  of (date − 365d) — and takes the LARGER issuance, not an average
  (`keeper/source-reconciliation.mjs` `reconcileIssuance`). `issuanceSource`
  is `coingecko` or `cmc` (whichever was larger; `-census-incomplete`
  appended as before) and the row carries `issuanceGecko`, `issuanceCmc`,
  `issuanceDisagreement: true` when the two differ by more than 5% of the
  larger. A CMC outage leaves CoinGecko alone and says so in
  `sources.defillama.cmc`. Until decision `2026-12-30-primary-source-inputs`
  `supply-weekly.json` ended 2026-09-13, so at the 2026-10-01 reconstitution
  every name took the fallback. From the 2027-01-01 reconstitution thirteen
  names (AAVE, AERO, CAKE, CRV, CVX, EUL, GMX, LDO, PENDLE, SKY, SYRUP, UNI, VVV)
  are read on chain, from points to 2026-12-27 that serve runs to 2027-01-06. The
  points are continued by hand before every later reconstitution. A name without
  a usable point takes the fallback, except AERO, which has none
  (`market_data_fallback: false` in the registry): there the reconstitution stops
  with an error and no record is written.
  If neither is available, issuance is `null`: for a **protocol** token this
  falls back to gross-revenue weighting for that name only (a documented
  bias toward overweighting unmeasured names); for a **chain** token this
  fails the `netBurn12m > 0` gate outright — an unmeasurable dilution is
  never assumed to be zero for the universe test itself.
- **Cap**: 35%, iterative proportional trim-and-redistribute (same shape as
  `keeper/update-nav.mjs`'s `applyCap`).
- **Reconstitution**: quarterly, first run after 00:00 UTC on Jan/Apr/Jul/Oct
  1 — implemented as "the calendar quarter changed since the last
  reconstitution," which is exactly that rule for a keeper that runs daily.
- **Tolerance**: at reconstitution, a name within 5 points of its
  mark-to-market drifted weight is not traded; anything drifted above 35% is
  always cut to 35% regardless of the 5-point tolerance.
- **Between reconstitutions**: no trading, no drift band — the book is only
  marked to market.

### qDEFI (DeFi Index)

- **Universe**: CoinGecko category `decentralized-finance-defi` ∩ DefiLlama
  protocol listing whose category is DeFi-family (Dexs, Lending,
  Derivatives, Yield, Yield Aggregator, CDP, Liquid Staking, Liquid
  Restaking, Restaking, Basis Trading, RWA, DEX Aggregator, Options,
  Synthetics, Insurance, Leveraged Farming, Staking Pool). Chain-native gas
  tokens (any symbol DefiLlama's `/chains` lists a `tokenSymbol` for) are
  excluded. **Oracles are explicitly included** (LINK, PYTH, …) even though
  DefiLlama tags them "Oracle"/"Services", not a DeFi-family category — this
  is a named, closed policy override in the rulebook (§1: "follow the
  data"), applied unconditionally, not gated by any allowlist.
- **Eligibility**: market cap ≥ $150M, 24h volume ≥ $5M, listing age ≥ 365
  days (same ath/atl proxy as qREV).
- **Ranking**: market cap, descending. N = 15. Rank buffer: kept while rank
  ≤ 17, forced in at rank ≤ 13. No exit hysteresis (the rulebook tested it —
  qdefi.md §7 — and found it changed nothing, since exits are driven by
  market-cap rank, which the rank buffer already smooths).
- **Weighting**: market-cap proportional, 35% cap, same iterative trim.
- **Reconstitution / tolerance / between-reconstitutions**: identical
  cadence and mechanics to qREV (same calendar dates, same 5-point
  tolerance, same always-cut-above-cap, no drift band).

### qAI (AI Index, 2026-09-22) — NOT IN FORCE

**Nothing is appended to `trackrecord/` for this index.** The rulebook is a
draft, `inception` is `null` in `keeper/rulebooks/qai.json`, and the step in
`.github/workflows/paper-index.yml` carries `if: false` with its commit paths
commented out. Dry runs only, until an owner decision anchors an inception
date.

**What it is.** A market-cap tracker of the AI theme — the same family as
qDEFI (a sector index of size), not qREV or Triens (quality screens). The
category has too few names with holder-attributable revenue for a quality
method to mean anything. The rulebook promises that the names two independent
sources both call AI are held in proportion to their size under a cap. It does
not promise that AI goes up: the research behind it lost to BTC in all six
backtest windows.

**The two-source rule.** A name must appear on **both** sides on the run day:

- CoinMarketCap's AI-family tag union — `ai-big-data`, `generative-ai`,
  `ai-agents`, `ai-agent-launchpad`, `ai-applications`, `defai` — read from
  the public, unauthenticated `data-api` listing endpoint (top 1000 by market
  cap, `tags` array). There is no API key in this repository and this call
  needs none; it is the "latest" sibling of the historical endpoint the
  research used for its weekly snapshots.
- CoinGecko's `artificial-intelligence` or `ai-agents` category, which also
  supplies this leg's price, market cap, volume and listing-age proxy. Several
  eligible AI names sit outside the top-500 markets pull, so these category
  rows are overlaid onto the daily price map on **every** run, not only at a
  reconstitution.

Either source unreachable means membership freezes at the last reconstitution;
there is no third source. Two quarters frozen is a §12 question for the owner.

**The chain exception.** A name carrying CMC's `layer-1` tag is out **unless**
it also carries `generative-ai` or `ai-agents` — the chain itself has to be the
AI product, not a platform that collects the tag because anything can be built
on it. `ai-big-data` alone is never grounds for a chain token. Same shape as
qDEFI's "chains out, one named exception". On 2026-09-22 this keeps TAO
(`layer-1` + `generative-ai`) and removes NEAR and ICP, which carry `layer-1`
and `ai-big-data` and nothing else from the AI family.

**Eligibility**: market cap ≥ $150M, 24h volume ≥ $10M, listing age ≥ 365
days. Listing age here is **CoinMarketCap's `dateAdded`** from the same call
that supplies the tags — the listing record itself, not the earlier-of-ath/atl
proxy the other legs use, which breaks for any name whose high or low is
recent (measured 2026-09-22: it read VVV at 295 days against a listing of
2025-01-28, and AKE at 73 against 2025-08-19). The proxy remains the fallback
when `dateAdded` is missing, and every member row carries `listingSource` so
which one was used is never a guess. The other legs are unchanged on purpose.
**Ranking**: market cap,
descending, N = 10, rank buffer kept while rank ≤ 13 and forced in at rank ≤ 8,
no exit hysteresis. **Weighting**: market-cap proportional with a 35%
single-name cap. **Reconstitution**: quarterly, same calendar dates and the
same 5-point tolerance as qREV/qDEFI, no drift band.

**Cash, and what it does and does not mean.** The cap here is a *hard* cap: a
residue it cannot redistribute is not forced back into the basket, it is held
as cash at a constant 1.0 with no interest (this is not the Barbell/Triens
DTB3 proxy). Cash rides inside the unit book as `__CASH__` at price 1, so the
tolerance test and the daily mark treat it as one more position; the record
reports it as a top-level `cashWeight` beside `eligibleCount` and `emptySeats`.
Note what that does **not** say: an empty seat does not by itself create cash,
because the weights renormalise across the names that are actually there
(owner 2026-09-22) — `emptySeats` is recorded as a count beside the level, not
converted into a cash weight. Cash appears when the caps leave weight with
nowhere to go, or when nothing is eligible at all — the backtest's 2023-Q1
quarter had zero eligible names and is recorded as 100% cash, not as a missing
day.

**Buckets are disclosure, never a rule.** Every member row carries `bucket`
(A compute/infrastructure, B base protocols and agents, C data/storage,
D consumer apps), `originChain` and `holdableOnGiwa`. None of the three gates
anything: the owner's 2026-09-22 decision put the paper index on the full
universe, non-EVM names included, and made holdability a column. There is no
bucket cap.

**A thin category, stated plainly.** On 2026-09-22 eleven names clear both
sources and all three gates, so all ten seats fill and the top name sits at the
35% cap. That concentration is the category's shape, not an
artefact of the rule, and it is printed at every reconstitution.

**No vault.** `basket.vault` is `null` and stays null: today's largest members
are non-EVM and fewer than five eligible names could be held on GIWA, which is
the rulebook's own condition for not building one.

#### qAI — open, found by running it

1. **The bucket table's coverage gap (rulebook §8 vs §1).** §8's fallback row
   and appendix-B item D6 say a name missing from the bucket table is held back
   from inclusion; §1 and the owner's decision say the bucket is a disclosure
   column and never a rule. Both cannot hold. This keeper follows §1 — the
   bucket never gates — and stamps `bucketSource: "tag-fallback"` on a row
   classified by the tag ladder instead, so the gap shows up in the record
   rather than silently removing names. On 2026-09-22 this decides two of the
   nine members. **Owner decision, not a worker's.**
2. **Appendix A's "three empty seats = 30% cash".** The weights quoted beside
   it sum to 100%, and the research engine that produced them normalises across
   the names present, leaving no cash. The two statements are inconsistent.
   This keeper implements the engine's behaviour, which is what reproduces the
   quoted weights. Flagged, not decided.
3. ~~The listing-age proxy (D5)~~ — **closed, owner 2026-09-22**: the listing
   date is CoinMarketCap's `dateAdded`, with the ath/atl proxy only as a
   fallback and `listingSource` stamped on the row. VVV and AKE pass the
   365-day gate on the listing record and are members; KITE is genuinely
   younger than a year and stays out either way.
4. **The two sources' market caps disagree, sometimes by a lot.** GRASS, a
   member today, reads $295.6M on CoinGecko and $106.1M on CoinMarketCap —
   different circulating-supply conventions, and on the CMC figure it would
   fail the $150M floor outright. Which number is right is 미확인. The gate
   stays on CoinGecko, the house source; the member row records both
   (`marketCap`, `marketCapCmc`) and sets `capDisagreement: true` whenever the
   two differ by 2× or more. Disclosure, not a second gate — an open item for
   the rulebook (owner 2026-09-22), not a rule this keeper applies.

### Barbell and Triens (sleeve indexes, 2026-09-22)

**Neither is in force.** Both rulebooks are drafts in the site repo, `inception`
is `null` in both JSONs, and their steps in `.github/workflows/paper-index.yml`
are disabled (`if: false`). Nothing is appended to `trackrecord/` for either
index until an owner decision anchors an inception date, one per index.

These two do not hold one ranked basket. They hold **sleeves**:

| | Barbell | Triens |
|---|---|---|
| Monetary | BTC 60% | BTC 30% |
| Working capital | 40% | 40% (+ empty seats) |
| Quality | — | 30% |

- **The monetary sleeve is a list, not a screen.** BTC alone. Changing the
  list is a rule change, not a data refresh.
- **Quality (Triens only)** is the qREV universe run through a different
  question. Same manual protocol map, same DefiLlama holder-revenue series,
  same supply registry with the same CoinGecko fallback, same market data,
  same rank buffer (8/13), same two-quarter exit hysteresis, same 2% floor and
  35% cap — one function, `evaluateRevenueUniverse`, serves both legs. Two
  things differ, and they are the product: (1) the trailing-12m ratio
  issuance ÷ holder revenue is a **gate** at θ = 1, where qREV lets the same
  number net the weight and keeps the name at the floor; a name whose issuance
  cannot be measured **fails** the gate rather than passing unverified; and
  (2) ranking is by **net revenue, descending** — there is no valuation
  ranking, because "is it cheap" is not a rule in this product.
- **Empty seats go to working capital.** Each of the ten Quality seats is 1/10
  of the sleeve. Eight eligible names means a 24% Quality sleeve and a 46%
  working-capital sleeve, and the record line carries `seatsFilled`,
  `seatsTarget` and `emptySeats` so the reader never has to infer it.
- **Reconstitution** is quarterly, the same day as qREV and qDEFI. Sleeves
  reset to target unless **every** sleeve is within 5 percentage points of its
  target, in which case nothing moves between sleeves. Inside the Quality
  sleeve the qREV per-name rule applies to sleeve-internal weights, with the
  cap always cut. No drift band, no conditional switch, no overlay.
- **Between reconstitutions** the book is only marked. Interest accrued in
  working capital stays in that sleeve and is redistributed only at the
  quarterly reset — which is what the backtest did.

#### The working-capital proxy, and why the record says `wcProxy`

The sleeve's rule is fiat-backed, fully-reserved stablecoins with a published
issuer attestation; interest-bearing forms are allowed. **No such asset is
canonical on GIWA yet**, and the name list is itself an undecided item. The
paper record therefore cannot hold the sleeve's real assets, and it does not
pretend to: it holds a synthetic $1 unit that accrues the 3-month Treasury
bill rate daily,

```
unitValue *= (1 + DTB3/100) ** (1/365)      once per calendar day
```

with FRED's last published print carried forward on days FRED does not publish
(weekends, holidays, and its two-to-three-day lag). Source: FRED `DTB3`, read
as the graph CSV and cached under `keeper/cache/`. When no live read works, the
run uses the most recent copy of the same series —
`keeper/wc-snapshot/fred-dtb3.json`, or a local cache file whose last print is
as late or later. A day the copy holds a print for uses that print; a day after
the copy's last print carries that last print forward. A record run names the
copy in `sources.workingCapital.source`, writes its line as on any day, and
then fails its step so the outage is seen; the interest of such a day is not
recomputed later. The carry-forward looks back at most 30 days (`rateOn`), so a
run that would accrue a day further than that from the copy's last print stops
and writes no line. There is no second source. Every record line carries
`wcProxy: "DTB3"`, and the sleeve block carries the rate used, the date it was
published, the accrued unit value and how many days were accrued.

It is the same assumption the research ran on, which is the reason to use it
rather than a zero-yield dollar. What it does **not** carry: the issuer's cut
of the bill yield, redemption risk, depeg, and any on-chain yield that is not
the bill. The real sleeve will differ by all of them. A same-day re-run accrues
nothing (the accrual window is exclusive of the last accrual date), so running
the keeper twice in one day cannot pay interest twice.

One parsing trap, recorded because it was live for an hour: FRED writes an
**empty** value field for a date with no print (800 of 18,970 rows in the
2026-09-21 download), and `Number('')` is `0` in JavaScript. Read naively, the
sleeve silently earns nothing on every holiday. `parseDTB3` drops empty fields;
the accrual was then checked against an independent computation of the same
series over the same window before it was believed.

#### Prices, and a missing price

BTC and the Quality names are marked from the same CoinGecko `coins/markets`
snapshot the other legs use — no new price source was added. A held name with
no price today is marked at its last known price for at most **three**
consecutive runs; on the fourth the run fails and writes nothing, rather than
publishing a level built on a price nobody has seen in four days.

#### Open, found by running it

- **`census_status: "incomplete"` in the supply registry — FIXED 2026-09-22
  (owner).** Some symbols in `keeper/supply/registry.json` never had their
  control-address census finished, so their weekly series is total supply with
  `excluded: 0` — flat for a token that looks fixed-supply, which measures
  issuance as zero. That is not a measurement, it is an unfinished one. The
  shared issuance path now refuses the registry for those symbols and falls
  back to the market-data supply series, with the fallback disclosed on the
  record row as `issuanceSource: "coingecko-census-incomplete"` (or
  `"unavailable-census-incomplete"` when there is no fallback either) — the
  rule both rulebooks' §8 already stated, and what the research engine does.
  LINK on 2026-09-21 is the case that surfaced it: issuance 0 and the θ ≤ 1
  gate passed before the fix, $877M against $58.5M of holder revenue and ratio
  14.99 after it — the rulebook appendix's own 15.0. **Every run before
  2026-09-22 used on-chain supply for incomplete-census names, contrary to the
  rulebook. Nothing is backfilled and no record line is rewritten**: the qREV
  and qDEFI series stand as they were recorded, and the change takes effect
  from the next reconstitution.
- **The 5-point tolerance at the sleeve level** is this keeper's reading of
  the rulebooks' §6. The backtests reset sleeve weights exactly every quarter
  and applied their 5-point tolerance to whole-portfolio name weights instead.
  Both rulebook JSONs carry the divergence in
  `reconstitution.tolerance.divergenceFromBacktest`.
- **RENDER** is in the copied protocol map with no ticker (`sym: "-"`), so it
  never enters the universe — the same known map gap listed further down, not
  a screen result.

## Data sources and fallbacks

| Use | Primary | Fallback | Notes |
|---|---|---|---|
| Market cap / price / volume (both indexes) | CoinGecko `coins/markets`, paginated to top 500 (2×250) | CoinPaprika `tickers` (price only) | CoinPaprika fallback cannot drive a reconstitution — matches both rulebooks' own §8 |
| qDEFI category universe | CoinGecko `coins/markets?category=decentralized-finance-defi` | none | membership freezes if this is unreachable |
| qAI classification (both sides must agree) | CoinMarketCap public `data-api/v3/cryptocurrency/listing` (unauthenticated, top 1000, `tags`) ∩ CoinGecko `coins/markets?category=artificial-intelligence` and `?category=ai-agents` | none | either source down → membership frozen at the last reconstitution (qai.md §8); two quarters → §12. No API key exists or is needed |
| qAI price / market cap / volume | the two CoinGecko AI category pulls, overlaid on the top-500 markets pull | CoinPaprika (price only) | the overlay runs every day, not only at a reconstitution — several members sit below the top-500 cut. CMC's own market cap is recorded beside CoinGecko's and gates nothing |
| qAI listing date | CoinMarketCap `dateAdded`, from the same listing call as the tags | earlier of ath/atl date (the other legs' proxy) | `listingSource` on each member says which was used. On branch `keeper/source-reconciliation` (qai.json / triens.json `eligibility.listingAgeRule = "earlier-of-cmc-and-proxy"`): the EARLIER of the two dates for qAI and Triens's Quality sleeve, both dates on the row when more than 90 days apart; qREV and qDEFI keep the proxy |
| qDEFI DeFi-family / chain check | DefiLlama `/protocols`, `/chains` | none | |
| qREV holder revenue | DefiLlama `summary/fees/{slug}?dataType=dailyHoldersRevenue`, per protocol slug from the manual map | none (rulebook §8: no substitute source for this definition exists) | a protocol whose fetch fails for every one of its adapters is dropped from that day's candidate list, not zero-filled |
| qREV issuance | `keeper/supply/` on-chain registry | CoinGecko historical market_cap/price (≈ circulating supply); on branch `keeper/source-reconciliation`, the larger of that and CoinMarketCap's historical-listing circulating supply | see "Issuance" above for exactly when each applies |

CoinGecko unreachable (2026-09-29 onward, keyless `coins/markets` → HTTP 403):
a mark-to-market day is priced from CoinPaprika — the top 500 for the markets
map, the full ticker list for qAI names outside it — and every leg still
writes its line. A due reconstitution is deferred to the next run under the
default policy (the fallbacks above: membership frozen, CoinPaprika price only),
and the line carries `sources.reconstitutionDeferred`. The opt-in
`PAPER_INDEX_DEGRADED_RECON=cache` path, the committed snapshots in
`keeper/cg-snapshot/` and the optional `COINGECKO_API_KEY` are described in
`keeper/RUNBOOK.md` → "CoinGecko access".

Rate-limit pacing uses `ruby -e 'sleep N'` throughout (never the shell
`sleep`), with a retry-with-backoff around the CoinGecko history endpoint
specifically, since it is the one most likely to 429 right after the
500-name markets pull.

## Basket marking — the on-chain leg (prepared 2026-09-16)

Each rulebook carries a `basket` block (`keeper/rulebooks/{qx20,qrev,qdefi}.json`):

```json
"basket": { "chainId": 91342, "vault": null, "faucet": null, "navBase": 100, "assets": {} }
```

`vault: null` means no basket exists and the keeper posts nothing. Once an
index basket is deployed on GIWA Sepolia (site repo,
`.github/workflows/deploy-index-basket.yml` → `QuadrixBasketVault` v3.1 with
one mock constituent per name), the block is filled — `vault`, `faucet`,
`assets: { SYMBOL: { address, decimals } }` in the manifest's order, and
`navBase` = the index level on the deploy day — and the daily run does three
more things AFTER the record line is written and anchored
(`keeper/basket-mark.mjs`, called from `paper-index.mjs`; the order is record
line → state → anchor → basket marks since 2026-10-01):

1. **navPerShare** = `level / navBase × 1e6`, six decimals. The contract
   refuses any single post outside ±15% of the last one, so a larger move is
   walked in steps of at most 14.9% — one transaction and one log line per
   step. The mark is for reporting: nothing that moves assets reads it.
2. **refPrice per constituent** from the same CoinGecko snapshot, in the
   contract's unit (USD × 1e18 per base unit of the mock), stepped the same
   way. An unchanged price is re-posted anyway: the post refreshes
   `refPriceUpdatedAt`, and v3.1's `fill()` refuses to execute against a
   reference older than `maxRefAge` (1h by default). A constituent without a
   price today is simply not posted — auctions in it fail closed, exits are
   unaffected.
   **Day band (vaults built from the 2026-11-28 source, 2026-12 redeploy).**
   Such a vault also refuses a post more than its `refDayBandBps` (Barbell
   10%, qX20 · Triens 20%, qDEFI · qREV · qAI 25%) from the asset's day
   anchor — the price before that UTC day's first post — and takes the
   day's posts in one `setRefPrices`. The keeper reads the vault's code: on
   such a vault each target is clamped to the band around today's anchor (a
   bigger move goes to the band's edge today and the rest on the next UTC
   day), stepped ≤ 14.9% inside it, and the day goes out as one
   `setRefPrices` per step round (one, unless a band above 14.9% is crossed
   in two steps). The deployed vaults keep one `setRefPrice` per step. A
   refused post leaves only that asset for the day: the others are posted,
   and the run reports the refusal (exit 1) at the end. Rehearsal:
   `keeper/rehearse-day-band.mjs` on an anvil chain.
3. **On a reconstitution day**, if the membership no longer matches the
   vault's registry, `keeper/pending-registry-{index}.json` is written with
   the adds, the removes, a `decisionSha256: null` placeholder and the exact
   `announceRegistryChange` / `executeRegistryChange` / auction calls the
   change needs. Nothing is announced on chain by the keeper: the
   announcement carries the sha256 of an anchored decision document, which is
   a human step (RUNBOOK, "During a rebalance").

If any name of the book being marked has no usable price in the day's pull,
none of the three happens that run: the marks are deferred, not computed
without the name (`markDeferred: missing-price`, exit 0; RUNBOOK failure
mode 6, 2026-09-30). The record line of qREV, qDEFI and qAI is written and
anchored as before.

A mark that fails — a reverted post, a failed RPC read, a NAV the band steps
cannot reach — is reported as `markFailed` and the leg exits 1 with the day's
line, state and anchor entry already written; the later legs of the workflow
still run (RUNBOOK failure mode 7).

`--index qx20` runs only this leg for qX20: its book is `keeper/state.json`,
written by `keeper/update-nav.mjs`, which keeps marking the NAV-tracker vault
every six hours and is not changed. No record line and no anchor are written
for qX20 here — its ledger is `keeper/nav-marks.jsonl`.

Every chain write is skipped, with a line saying so, when `KEEPER_PK` is not
set, on `--dry-run`, or while `basket.vault` is null — the marks are still
computed and printed as `would setNav(...)` / `would setRefPrice(...)`.

**Where the basket and the index rules disagree — stated, not hidden:**

- *Seven-day registry delay vs. a reconstitution the record applies the same
  day.* The paper level trades on day 0; the vault cannot add or drop a name
  before day 7, and cannot finish the swap until the auctions drain the
  leaving asset. The basket therefore lags the index at every reconstitution
  and the tracking difference is real, not rounding. The keeper does not
  paper over it: the record is the index; the vault's `navPerShare` is the
  index; the vault's holdings are what they are and `redeem()` pays those.
- *A ±15% band vs. a daily mark.* A day the market moves 20% is posted in
  two steps within one run; the band is not a cap on the level, only on the
  step. The keeper's ±15% sanity halt in `update-nav.mjs` is a different
  thing (a bad-feed stop for the NAV tracker) and still applies there.
- *Reference precision for 18-decimal low-price tokens.* The contract's
  reference unit is USD × 1e18 per base unit, which for an 18-decimal token
  is the USD price in whole units — ETH posts as `2395`, and a sub-dollar
  18-decimal token cannot be posted at all. The testnet mocks side-step this
  by choosing decimals per price (site repo `contracts/baskets/gen-manifest.py`);
  mainnet does not get to choose and needs a scale change in the contract.
  Listed as open.

## What is NOT implemented

- **Acting on special corporate events** (token migrations like MKR→SKY,
  hacks, delistings) — out of scope at the paper stage. If one happens while
  the keeper is running it will most likely surface as a missing price or a
  sudden eligibility change; that day's run should be reviewed by a person,
  not auto-resolved. What IS implemented (2026-09-29, branch
  `keeper/special-situation-log`) is the paper-stage rule of
  value-capture.md §9 (D17) — the record says whether a trigger fired: for
  qREV and Triens's Quality sleeve, every run writes `specialSituation`
  (`keeper/special-situation.mjs`, definitions in the rulebook JSON's
  `specialEvents.triggerLog`, tests in `keeper/special-situation.test.mjs`)
  with trigger A (24h −40% vs BTC on two price sources AND TVL −50% in 48h;
  the incident-notice alternative is not machine-checked), B (weekly
  control-address outflow ≥ 5% of circulating, from
  `keeper/supply/supply-weekly.json`, measured only where that series is no
  older than 10 days — it ended 2026-09-13 until the decision
  `2026-12-30-primary-source-inputs`, so B reads "not measured" on the
  lines of 2026-09-30 to 2026-12-31, and is measured for the names with points on
  the lines of 2027-01-01 to 2027-01-06) and C (a held name without a price). It
  never changes membership, weights or the level. qDEFI, qAI and Barbell have
  no such triggers in their rulebooks (§9 there is qX20 §9: the rule follows
  the price) and carry no field.
- **Hourly / intraday checks** — the keeper is a once-a-day job, same
  cadence as `scripts/track-record.mjs`. There is no sanity-move circuit
  breaker like `keeper/update-nav.mjs`'s ±15% halt (nothing here posts an
  on-chain NAV that a bad print could corrupt; the worst case is a bad
  number in a rules-only jsonl line, which the next day's run does not
  compound).
- **Rebalance execution.** The keeper marks; it does not trade. Registry
  changes (announce, wait seven days, execute, drain by auction, finalise)
  and weight rebalances (dutch auctions between members) are the next step.
  What exists today is the pending-registry file and the RUNBOOK procedure.
- **Non-EVM on-chain issuance history** — the supply registry has weekly
  history only for the EVM chains its own pipeline could reach with a free
  archive RPC (Ethereum, Base, Optimism, Arbitrum). Solana/Tron/Hyperliquid/
  Cosmos-chain tokens (JUP, RAY, PUMP, HYPE, TRX, INJ, AVAX, BNB, SOL, DYDX)
  fall back to market data for issuance. On BSC, CAKE has weekly points from
  2025-12-28 (read 2026-12-28; until then no node that serves past state had
  been found, see `keeper/supply/README.md`); XVS has none and falls back.
- **A qDEFI protocol/token manual mapping table.** qREV has one
  (`qrev-protocol-map.json`); qDEFI does not yet, and qdefi.md's own D5 says
  so ("표 없음"). Two concrete, rulebook-predicted consequences observed in
  the 2026-09-15 dry run, below.
- **BNB in the qREV chain-token universe.** The rulebook's 2026-09-15
  decision treats BNB as a chain token subject to the net-burn test, but
  the copied protocol map (dated 2026-09-14, before that decision) has no
  BNB row at all. Adding one needs the same anchored-decision process as any
  other change to the manual map (rulebook §1/§10).

## Known gaps found by actually running it (2026-09-15 dry run)

- **qDEFI + HYPE**: DefiLlama lists a "Hyperliquid L1" chain entry with
  `tokenSymbol: HYPE`, so the mechanical "chains are out" rule (qdefi.md §1)
  excludes HYPE — even though qdefi.md's own worked appendix includes HYPE
  at #1 (35%, capped). The rulebook's D5 names exactly this ambiguity as
  unresolved ("HYPE/PUMP cases — no table yet"). This implementation follows
  the written mechanical rule as it stands today rather than quietly
  special-casing HYPE; closing D5 with a manual override table (same
  mechanism as qREV's protocol map) is an owner decision, not something to
  infer from the appendix.
- **qDEFI + PUMP**: qdefi.md §3 predicts, by name, that PUMP's DefiLlama
  symbol lookup collides with an unrelated protocol ("PumpSwap", category
  Dexs) and is wrongly classified as DeFi-family as a result, absent a
  manual mapping table. The 2026-09-15 dry run reproduces exactly that:
  PUMP appears in the qDEFI basket at ~6.3% via the PumpSwap collision, not
  because pump.fun (a Launchpad, meant to be excluded) actually qualifies.
  Same fix as HYPE: a manual protocol/token table, not yet built.

## How to run

```bash
cd quadrix-track-record
node keeper/paper-index.mjs --index qrev  --dry-run   # writes keeper/dryrun/
node keeper/paper-index.mjs --index qdefi --dry-run
node keeper/paper-index.mjs --index qrev              # writes trackrecord/
KEEPER_PK=0x... node keeper/paper-index.mjs --index qrev --anchor
node keeper/paper-index.mjs --index qai    --dry-run   # AI index, dry run only (not in force)
node keeper/paper-index.mjs --index barbell --dry-run  # sleeve index, dry run only for now
node keeper/paper-index.mjs --index triens  --dry-run
node keeper/paper-index.mjs --index qx20 --dry-run    # basket leg only, from keeper/state.json
KEEPER_PK=0x... node keeper/paper-index.mjs --index qx20   # posts the qX20 basket's marks (once basket.vault is set)
```

`--dry-run` does not de-duplicate by date (unlike the production path),
specifically so it can be run more than once in one day to exercise both the
reconstitution branch (first run / new quarter) and the mark-to-market-only
branch (any other day) without waiting for a real quarter boundary.

Refreshing the copied inputs (`keeper/rulebooks/qrev-protocol-map.json`,
`keeper/supply/*.json`) is a manual step: re-run the site repo's
`docs/research/qrev/supply/{build_registry.py,fetch-supply.py}` and the
hr-protocols scrape, then copy the outputs over. Per both rulebooks (§1,
§10), any change to the manual maps is itself a decision that should be
anchored, not a silent data refresh — this keeper does not do it
automatically, on purpose.

## Verification

`scripts/verify.mjs` now accepts `--series qrev` and `--series qdefi` in
addition to the existing `dry`/`live`/`all` (which still means dry+live
only — unchanged). Paper-index records hash-chain and anchor-check exactly
like the operating record, under their own calldata prefix
(`qxpi-qrev:`/`qxpi-qdefi:` vs. the operating record's `qxtr:`); they carry
no `decisions` field, so that check is skipped for them rather than failing.
