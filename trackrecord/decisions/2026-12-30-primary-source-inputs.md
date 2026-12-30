# qDEFI, qREV, Triens — the 2027-01-01 reconstitution reads its inputs from the sources the rulebooks name, decided 2026-12-29

**Decided:** 2026-12-29 (owner; the words: "모두 1차 출처로" — all from the primary sources).

1. Names whose source changed a name or a line are followed: AERO in listing age, revenue and issuance; UNI in revenue.
2. Issuance is read on chain for thirteen names. The weekly points stopped on 2026-09-13, so the reconstitution of 2026-10-01 read market
   data for every name; the decision of 2026-09-29 recorded that fallback as holding "until the supply pipeline is refreshed". SKY's series
   is brought to the rulebook's formula.

**Effective:** once this document is anchored, at the first keeper run on or after 2027-01-01 00:00 UTC. The ledger's `effectiveFrom` is
the date in the file name. No earlier record line changes. The inputs are read only at a reconstitution and are not date-gated in code,
except in the daily section 9 log, which moves no member, weight or level. If a data-source outage defers the reconstitution, they are
first read at the deferred run; from 2027-01-07 that run needs new AERO points, and the other twelve names fall back without theirs.
**Series:** `trackrecord/record-qdefi.jsonl`, `trackrecord/record-qrev.jsonl`, `trackrecord/record-triens.jsonl`. All times are UTC.
**Known in advance, not tested:** the outcome of the rehearsal below was known. These are definitions and measurements; no backtest was run.

## 1. Names whose source changed

| Input | Before | After |
| --- | --- | --- |
| Listing age, AERO | CoinGecko's new listing: 70 days (Triens also reads CoinMarketCap: 1,064 days) | the previous listing counts too: from 2023-10-16, 1,173 days |
| Holder revenue, AERO | two Aerodrome lines, zero since 2026-10-23: USD 63.8 million in the trailing year | those two and Aero's two new lines: 80.7 |
| Holder revenue, UNI | Uniswap v3 alone: 56.4 | v3, v2 and v4: 73.0 |
| Issuance, AERO | market data across two contracts, which reads zero | on chain, across the move |

- On 2026-10-22 Aerodrome Finance (AERO) became Aero (AERO) on a new contract: 1 old AERO for 1 new, 1 VELO for 0.044 new. CoinGecko opened
  a new listing and DefiLlama new revenue lines. On 2026-11-27 DefiLlama split the UNI-burn line across Uniswap v2, v3 and v4.
- Age: section 9 of `qdefi.md` says that a migrated token is an existing constituent when the source recognises the continuity; CoinGecko's
  pages for the old and the new listing each name the other. This document gives that draft (open item D8) effect in the four indices that
  read CoinGecko's listing-age proxy (qAI too, where it reaches no name today), through the closed list
  `keeper/rulebooks/listing-successions.json`. A name enters it only by a decision; it holds AERO alone.
- Revenue: by section 8 of `value-capture.md` a renamed or split adapter enters the map by an anchored decision. UNI's two rows are a split
  of the v3 line; the split itself did not change the source's total for UNI. AERO's two replace the two Aerodrome lines; about a fifth of
  what they report (USD 3.3 of 16.9 million since 2026-10-22) comes from chains the old lines did not cover.
- AERO's issuance = (new AERO supply - new AERO held by the two migration contracts) + (old AERO supply - old AERO taken in and locked). A
  one-for-one exchange adds nothing. The 107.4 million new AERO that went to VELO holders count as issued. Counted with VELO in both years
  (USD 108.8 million), as emissions only (102.2) or on the old contract alone (80.0, 0.99 times its revenue, which passes Triens' gate), the
  members are the same and the weights within 0.01 points.
- AERO has no fallback: market data shows less AERO than a year ago, which reads as zero. Without a weekly point within 10 days, a
  reconstitution of qREV or of Triens stops with an error and writes no line. Daily lines between reconstitutions do not need the points.

## 2. Issuance read on chain

- Section 8 of `value-capture.md` and of `triens.md` name the on-chain supply registry first, market data only for what it cannot measure.
  The first lines of qREV (2026-09-16) and Triens (2026-09-22) read the registry for the names it then measured, and UNI's issuance read
  zero. On 2026-10-01, on market data, it read USD 182.5 million, and UNI's weight in qREV went from 11.80% to 2.38% (that day the count of
  names also went from ten to fifteen).
- Read now: every token that has a contract to read on a chain whose past state public nodes serve, unless its address census is incomplete.
  AAVE, AERO, CRV, CVX, EUL, GMX, LDO, PENDLE, SKY, SYRUP, UNI and VVV get the 15 Sundays from 2026-09-20 to 2026-12-27. CAKE had none,
  because no such BSC node had been found; it gets 53, from 2025-12-28. Only AERO's (above) and SKY's (below) definitions change. VELO is
  not continued: AERO replaced it.

Issuance over the trailing year, USD million at the prices of 2026-12-28. LDO reads zero in both; EUL, which is not a candidate, reads
zero on chain:

| Name | Market data | On chain |
| --- | --- | --- |
| AERO | 0 | 145.2 |
| VVV | 230.8 | 137.4 |
| CAKE | 55.4 | 15.1 |
| CRV | 19.7 | 14.5 |
| SKY | 12.2 | 11.6 |
| SYRUP | 6.1 | 3.4 |
| GMX, CVX | 2.6, 10.4 | 2.0, 0.05 |
| AAVE, UNI, PENDLE | 25.0, 24.5, 8.9 | 0 for each |

- AERO reads higher on chain. Every other name reads lower or the same, which favours those names. A fall counts as zero. UNI: 7.4 million
  left the treasury and 16.3 million were burned, which is also UNI's holder revenue. PENDLE: total supply did not move.
- CAKE = total supply less the burn address. It moves by up to 48 million from one Sunday to the next, against 10.0 million over the year;
  why was not determined. Between the jumps it fell, from 355.5 million (2025-12-28) to 335.3 million (2026-10-25); since November it has
  been between 345.7 and 382.3 million. Started on 2025-12-28 and ended on any of the 53 Sundays, its issuance is at most USD 43.6 million,
  below its revenue of 46.1: at this reconstitution, whether it passes Triens' issuance gate does not turn on the last week.
- SKY: section 1 of `value-capture.md` measures it as SKY plus unconverted MKR at 24,000, less protocol-controlled balances (the SKY the
  converter holds for MKR not yet converted is not counted twice; `keeper/supply/README.md`). The registry here held plain total supply,
  which would read zero. By the formula the total fell by 187.8 million and the controlled balance by 449.7 million: 261.9 million count as
  issued. The entry and the whole series are replaced; from this run the keeper measures SKY by that formula for qREV and for Triens. D9 of
  `triens.md` stays open in one part: the published qREV backtest still reads SKY from market data. The two published lines that read SKY
  here (2026-09-16 and 2026-09-22) had zero, and so does the formula.

## Before and after, on data of 2026-12-28

A rehearsal of the 2027-01-01 run on market data stamped 02:41 to 02:43. One day's data, not a projection.

| Index | Rules before | Rules after |
| --- | --- | --- |
| qDEFI | AERO leaves (held at 1.31% on 2026-12-27); PYTH stays, 1.04% | AERO stays, 1.34%; PYTH leaves |
| qREV | UNI is not bought: 1.76%, target 3.57% | UNI is bought: 8.02%, target 7.98% |
| qREV | AERO fails three screens, kept one quarter on notice: 3.66%, target 7.13% | AERO passes: 3.45%, target at the floor, 2.52% |
| Triens | AERO is bought from 0.42% to 2.80%; UNI 0.97% | AERO fails the issuance gate (1.80 times its revenue), kept one quarter on notice: 0.44%; UNI 3.19% |

- UNI is bought in qREV because both of its readings change. With the revenue alone its target is 5.58%, with the issuance alone 6.38%:
  within 5 points of the 1.75% held, so not bought. With both, the margin over the 5 points is 1.2.
- It is paid for in qREV by HYPE 35.50% to 33.45%, TRX 23.39% to 21.57%, every other name by 0.4 points or less. In Triens the rest moves by
  0.2 points or less. PENDLE (1.21 times its revenue before, zero after) and CAKE (1.20, 0.33) pass Triens' issuance gate. CAKE's reading
  decides a seat: on market data, or ended on either of its two highest Sundays (2026-09-20 and 2026-12-13), AERO would leave and CRV would
  enter at 0.98% or 0.99%. As it is, CRV passes every screen but ranks 9th; a new name enters at 8th or better.
- AERO takes qDEFI's last seat narrowly: 16th by market cap, 4.3% above PYTH. If they change places, PYTH stays.

## What was left alone, and what remains

- Market data still measures the native coins, which have no token contract to read (HYPE, TRX, BNB), and the names with an incomplete
  census (LIT, JUP, ASTER, LINK, NEAR, RAY and others). The weekly reads of current values that section 8 prescribes for chains without
  past state have not started. For AERO, CRV, CVX, GMX, PENDLE, SYRUP and VVV the registry lists no treasury address, so what leaves a
  treasury is not counted. VVV's entry omits the zero address, which holds 34.0 million VVV; VVV gets no seat either way.
- No other held name has a listing or a revenue line that changed its name since 2026-10-01 and is missing here. The six largest lines of
  held names that the map never carried, USD 2.6 million in all, are not added; they would move no weight by more than 0.02 points.
- The points serve runs to 2027-01-06; after 2027-01-01 the next reconstitution is on 2027-04-01. The thirteen are continued together in
  the week before each reconstitution, none alone; continuing them needs no new decision. Without new points AERO stops the
  reconstitution of qREV and of Triens, held or not. A name of the other twelve without its points is read from market data, and
  `issuanceSource` says so.

## Where it is applied

The commit that carries this file: keeper code with a test, its data and documents, and the rulebooks. The site follows. The sha256 of
eleven of that commit's files, before it and with it:

- `keeper/rulebooks/listing-successions.json` new file → `995f672af59a585536b68126ead881bf2514ed0c3519b222e1770feee9a03aa5`
- `rulebooks/qdefi.md` `fdd3d221df014f318d17f50abccdac75883e7ca5897daf79e1a63636b47bf19b` → `3652e8661727b61086421f81b5fef14335c9eca96f34fd2f5f77acfb71e51387`
- `rulebooks/value-capture.md` `8e7bead52190420bc6ff18fbbaeb3fbcdd48265be3fb1f4be1b925f01f6b9c57` → `5ae9cf5c457c728291f12a5b0a264202d9095c5fcc9567bddc5e886431d7fc2a`
- `rulebooks/triens.md` `37947887237f83418ad4282544cc99791138714d94e5d6378f64bc972e127d6b` → `68cb4044087e5569584f22368a209623a7f248cd3416af06d6ce2b36bbd6eb84`
- `rulebooks/qai.md` `4f022540fbe08e714fc6ec901692d5f31d8c7d28d7c9f0af695dd0977cb140de` → `1556841b86de69774b8699b3585155a8633c6307759084be291563c3451daf83`
- `keeper/rulebooks/qrev-protocol-map.json` `18953ee95fa1fe40637d697d9c7e7867a8e1cf87d158792647cbadaa9372d686` → `b861af9377de2fd4821eaad9e2f872cdb88df0fb18a6571aa26b1102e88b8953`
- `keeper/supply/registry.json` `12d79fbe2b6eca3ddb3f5106573a853d995ca2fa0a05ba3529c702f3f616c1d6` → `f4a5d9da8ece65e22e8370cd73f83d343639f1b4cc7a27722ac78d4f2fd14d82`
- `keeper/supply/supply-weekly.json` `84b682b6bb3f9b8464714417f328dafcf9f44718a69c1281a03eca68a8467cd0` → `0522869a7358e74a8a1a1e363df8ee1bf0869a72341fca75a053a4b9c2125633`
- `keeper/rulebooks/qdefi.json` `38f07aca79fa661cd917139cd620b8557461e564e082d5083c96821849720d92` → `96b3dc3188509e105d1e13b61d54bcc68dd01415dcd3db0617857d0222484544`
- `keeper/rulebooks/qrev.json` `0903fff2af2a6b35cd8c5dab51ccdf5dc7a41331be0afed9e0113eddf6103a33` → `dd3100272bf6bb15e60998e40dbff32907311f8f3ea7dcacdbb3e2de462a8044`
- `keeper/rulebooks/triens.json` `6fdae9ecbf930cce987c757f8f22b935e77af423f4e17ecae18469e8c11c1b9b` → `6f89c7db9da2be2157c92df734b0c16b7d57983daf1c5a695d1f5e0458a6718d`

In the last three only texts change: `source.rulebook` in each; `specialEvents.note` in qDEFI's; `issuance.primarySource` in qREV's;
`issuance.fallbackSource` in qREV's and Triens'; in Triens' also `source.sharedRulebook`, and `issuance.skySource`, which takes the place
of `issuance.openQuestion`.

Earlier decisions pin nine of the eleven. `2026-10-02-rulebooks-published` pins the four under `rulebooks/`, and
`2026-09-16-qrev-paper-inception` and `2026-09-22-triens-paper-inception` pin `qrev-protocol-map.json` and `registry.json`, with the values
before. `2026-12-09-testnet-vaults-redeployment` pins the last three at commit `143ef6b03314f4a84a2b061b2a155b8571d3eab8`. The values it
pins stay true of the files at that commit; they are the values before in the last three lines above.
