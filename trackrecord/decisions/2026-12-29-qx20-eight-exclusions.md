# qX20 — eight names join the exclusion list under categories it already has, decided 2026-12-29

qX20 is the rules-based index of the 20 largest crypto assets by market cap, after a list of exclusions.
**Decided:** 2026-12-29 (owner; the words: "여덟 모두 넣어" — put all eight in).
**Effective:** once this document is anchored, at the first keeper run on or after 2027-01-01 00:00 UTC, the monthly
reconstitution of 2027-01. The ledger's `effectiveFrom` is the date in the file name. Nothing is applied or recomputed for
earlier dates. All times are UTC.

## What changes

| Tickers | Before | After, from 2027-01-01 |
| --- | --- | --- |
| EURSAFO, USDY | not on the list | excluded: tokenised RWA/money-market shares |
| U, OUSD, USDGO | not on the list | excluded: stablecoins |
| RETH | not on the list | excluded: staking/restaking derivatives |
| JLP | not on the list | excluded: LP tokens and vault shares |
| WBNB | not on the list | excluded: wrapped and bridged representations |
| Tickers in force | 44 (43, and XAUT since 2026-10-01) | 52 |

## Why

The rulebook (section 3) already excludes these five categories, but its list is written ticker by ticker: a name stays
eligible until the list names it. A name is added here if, on 2026-12-28, it was in one of the two windows the keeper reads
(CoinGecko top 60; CoinPaprika top 80, used only when CoinGecko fails), clearly belongs to one of those categories, and was
not on the list. These eight are all the names that meet that. No category is added or reworded. An exclusion category
defines the universe; it is not a tested parameter, and no test result is claimed for it.

- EURSAFO, Spiko Amundi Overnight Swap Fund (EUR): a share class of a tokenised UCITS fund, as CoinGecko describes it.
- USDY, Ondo US Dollar Yield: a tokenised note secured by short-term US Treasuries and bank deposits, says its issuer.
  CoinGecko also lists it as a yield-bearing stablecoin; either category is excluded.
- U, United Stables, and OUSD, Open USD: stablecoins, say the sites of the two projects. USDGO: a US dollar stablecoin
  issued by Anchorage Digital Bank, as CoinGecko describes it.
- RETH, Rocket Pool ETH: a liquid-staking token, and WBNB: wrapped BNB, as CoinGecko classifies them.
- JLP, Jupiter's liquidity provider token: a share of a liquidity pool, says its issuer. Section 3 names it as an example.

## Measured on 2026-12-28

Each cell: raw rank / rank after the exclusions in force today / market cap in billion USD. CoinGecko data are stamped
02:41:51 and CoinPaprika data 02:45:05. A dash means the name is not in that window.

| Name | CoinGecko top 60 | CoinPaprika top 80 |
| --- | --- | --- |
| EURSAFO | 34 / 20 / 2.382 | - |
| USDY | 35 / 21 / 2.374 | - |
| SUI, the lowest-ranked member | 36 / 22 / 2.335 | 39 / 20 / 2.331 |
| TAO, not a member | 37 / 23 / 2.120 | 40 / 21 / 2.142 |
| U | 41 / 26 / 1.832 | 44 / 24 / 1.826 |
| OUSD | 51 / 33 / 1.524 | 54 / 31 / 1.535 |
| USDGO | 57 / 37 / 1.245 | - |
| RETH | - | 74 / 45 / 0.783 |
| JLP | - | 77 / 47 / 0.747 |
| WBNB | - | 80 / 49 / 0.730 |

What the two lists give at a January run, on the CoinGecko data above: one day's data, not a projection. The rule: a member
stays at rank 23 or better, an outsider at 17 or better comes in, the 20 best ranked are kept, and a free seat goes to the
best-ranked outsider.

- At those values no name enters or leaves, with either list. With the new list SUI ranks 20 and TAO 21.
- If SUI alone falls, it leaves at a fall of 10.8% with today's list, and EURSAFO takes the seat; with the new list it
  leaves at 21.9%, and TAO takes the seat.
- If every name except BTC and the eight falls by 20%, today's list replaces SUI with EURSAFO; the new list changes nothing.

## What does not change, and what is not decided

- The book until that run, every NAV mark and record line already published, and every other rule stay as they are. New daily
  lines of `trackrecord/record-live.jsonl` list this document from its file date.
- Matching is by ticker, so another asset with one of these tickers is excluded too (`U` is one letter). On
  2026-12-28 neither CoinGecko's top 500 nor CoinPaprika's top 80 had a second asset with any of the eight. The top 500 of
  CoinGecko's DeFi category, which qDEFI reads, had one: Origin Dollar, ticker OUSD, rank 276 there, itself a stablecoin.
- The paper indexes qDEFI, qREV, qAI and Triens (its Quality sleeve) share the list. On 2026-12-28 no paper index held any of
  the eight.
- On 2026-12-28 CRO and HTX were in both windows and not on the list, and CoinGecko labelled both as exchange tokens. The
  rulebook's test for that category is the issuer's control of the market's price and circulation (section 3). This decision
  does not apply that test to them, so they stay eligible.
- `2026-09-28-qx20-xaut-exclusion` left USDY undecided and noted EURSAFO, U and USDGO outside the window; this document
  closes that for these four only.
- Other names that clearly belong to the five categories above, and are not on the list, ranked below the windows on
  2026-12-28. CoinGecko, 61 to 100: SOFID, USTB, EURCV, GHO, JAAA, USD0, EURC, EUTBL. CoinPaprika, 81 to 100 (data stamped
  02:06:05): RSETH, EURCV, GHO, USDC.E, METH, USD0; in that reading RSETH was 81st, next to WBNB at 80th. They stay off the
  list until a later decision names them.

## Where it is applied

The commit that carries this file: `keeper/update-nav.mjs`, `keeper/paper-index.mjs` (the eight, dated 2027-01-01, with a
test), `keeper/rulebooks/qx20.json`, `keeper/RUNBOOK.md`, `rulebooks/README.md` and `rulebooks/qx20.md`, where the size of
the list, wrongly stated as 55, is corrected to 52 (44 from 2026-10 through 2026-12). The site's copies follow in a later
commit.

The sha256 of three of the files in that list, before and after the commit that carries this file:

- `rulebooks/qx20.md` before: `258f740420773cd4e5e0d4a142236990aae2c830835da592b85f234475ae4075`; after:
  `60ceae7781dfa50d455966f21c6b66b08d369e6e3499a10b8b134559f02b355a`
- `keeper/rulebooks/qx20.json` before: `e107b59fb21c23518700364b2ef4e69a8193440249963224388c4384b5c685e9`; after:
  `2d1b44b937dbbe033340fe6ecfb76892f939245596f9c75feb5b8a5eb4bc8dd5`
- `keeper/update-nav.mjs` before: `cc0c3278baa65db91a957b4c89dad16db2e633cb61e4f3870291fafcec0edff6`; after:
  `a5a2fbf15db76bf2d572a6c157432e555f9085ed7a44fb4964d740ac39b60518`

The commit that carries this file changes two keys of `keeper/rulebooks/qx20.json`: `universe.exclusions`, and
`source.rulebook`, which then names `rulebooks/qx20.md` of this repository.

For each of these three files, the newest value that an earlier decision pins, and the decisions that pin it:

- `2026-10-02-rulebooks-published` pins `rulebooks/qx20.md`, with the value before.
- `2026-12-09-testnet-vaults-redeployment` pins `keeper/rulebooks/qx20.json` and `keeper/update-nav.mjs` at commit
  `143ef6b03314f4a84a2b061b2a155b8571d3eab8`.
- `2026-12-14-qx20-basket-reconstitution` pins `keeper/rulebooks/qx20.json`, with the value it has at commit `143ef6b`.

Each of these values stays true of its file at commit `143ef6b`. For `keeper/update-nav.mjs` that value is also the one before
the commit that carries this file. For `keeper/rulebooks/qx20.json` the value before that commit is the one at commit
`f858f7569133b56a821d0155d9cb35f74ecc226f` of 2026-12-22, which added LTC to the file's `basket.assets`.
