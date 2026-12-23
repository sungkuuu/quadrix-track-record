# Testnet vaults — five comments in the published basket source are not true of the code; a correction to the record, 2026-12-23

**Written:** 2026-12-23. **Effective:** 2026-12-23 — the ledger's `effectiveFrom` is the date in the file name; this
document changes nothing in any vault. **Concerns:** the six baskets deployed on 2026-12-08 on GIWA Sepolia (chainId
91342): qX20, qAI, qDEFI, qREV, Triens and Barbell. All dates and times are UTC.

## What this document does

On 2026-12-23, from 02:09 to 02:12, the source of the ten vaults of decision
`2026-12-09-testnet-vaults-redeployment` was published on the chain's explorer, `https://sepolia-explorer.giwa.io`, with
its comments. Compiled, with the values that each constructor sets in place, it gives the deployed code byte for byte.
Five passages in the comments of the basket source are not true of that code. This document names them and says what is
true.

The comments stay as they are on the explorer. A changed comment changes the metadata hash at the end of the compiled
code, so a corrected file would match neither the deployed code byte for byte nor the sha256 that the decision states.

## Words used here

- **Basket**: a vault that holds several assets. It trades only through auctions: it sells one of its assets and is paid
  in another.
- **Keeper**: the key that posts a price for each asset (the reference price) and opens the auctions.
- **Fill**: a purchase in an auction. The auction price starts at 102% of the value at the reference prices and falls to 99%
  of it.
- **Reference walk**: a series of posts that moves a reference price step by step. One post moves it by at most 15%.
- **Day band**: the limit on how far a reference price may be from the price in force before that UTC day's first post:
  10% on Barbell, 20% on qX20 and Triens, 25% on qAI, qDEFI and qREV.
- **Yesterday's start price**: the reference price at the start of the previous UTC day, or of an earlier day when the
  keeper did not post on the previous one. It was posted before that day began: it is 24 to 72 hours old when the keeper
  posts every day, and 48 to 96 hours old the day after a missed day (lines 85–88 of the basket source).
- **Daily loss budget**: the most that the fills of one UTC day may lose, as the vault counts it: 3% of the vault's value
  at yesterday's start prices.
- **Guardian**: a separate key whose one power is to stop the keeper.

## What is wrong

Lines are those of `QuadrixBasketVault.sol`, sha256
`224fb7854eefdce172d1bfa3bb344620bf37da56cc3cc99412e3837fdabbcd02`.

1. Lines 79–80: "Later fixes (in this file, NOT in the deployed vaults — neither the 2026-10-21 redeploy nor qVOL)".
   The fixes listed under it, lines 81–115, are in the six baskets deployed on 2026-12-08.
2. Lines 90–92: "So a keeper reference walk earns nothing for at least 24 hours after it is posted (until the second UTC
   midnight after it)".
3. Lines 176–178: "So a stolen keeper key's reference walk earns nothing for at least 24 hours after it is posted (until
   the second UTC midnight after it)".
4. Lines 1064–1065: "a keeper reference walk earns nothing for at least 24 hours after it is posted".
5. Lines 1161–1163: "Loss at yesterday's start prices (_lossAnchor) — not at the latest post, so a keeper that walks a
   reference today or late yesterday cannot make a below-market fill book zero loss".

Passage 1 was written before that deployment and names only earlier vaults. Read as a comment on the six baskets, it is
not true.

Passages 2 to 5 make the loss from a stolen keeper key look smaller than it can be. They hold only while the market prices
of the assets stand in the same proportion to one another as yesterday's start prices do, and passages 2 to 4 only if
"nothing" is read as nothing beyond the daily loss budget.

## What is true

- **A fill is priced at the keeper's latest reference prices** (lines 1141–1155). Yesterday's start price never sets the
  price of a fill. It is used to count the loss (lines 1170–1173) and to measure the value that the daily loss budget is
  3% of (line 1192).
- **The 24 hours are not a time without loss.** They are the time before a moved reference price can itself become the
  price that losses are counted at.
- **The holder of a stolen keeper key can take the daily loss budget within seconds.** Bidding on the six baskets is open
  to any address, so the same person can open an auction and fill it. That person needs some of the asset that the vault
  buys, to pay for the fill. A fill can go down to 1% below the reference price, and repeated fills use up the budget. No
  reference price has to move for this.
- **The budget bounds the loss that the vault counts, not the loss at market prices.** When the market prices of the assets
  no longer stand in the same proportion to one another as yesterday's start prices do, the holder of the key can bring
  the reference price of each asset that moved back to yesterday's start price, as long as that price is inside today's
  day band, and trade at those prices. When it is outside, the holder can bring the reference price to the edge of the
  band and trade there. In both cases the vault counts no loss, and the budget stays unused. This works with an asset that
  has risen and with one that has fallen. The loss at market prices can be larger than the budget.
- **The same condition belongs to other comments in the file.** Lines 61–64, 320–323, 335–339 and 1062–1064 say that the
  budget bounds what auction fills lose in a day: it bounds the loss that the vault counts. Lines 1127–1128 and 1165–1166
  say that a loss against fair value is charged to the budget: what is charged is the loss at yesterday's start prices.
- **A basket refuses a fill** when either asset has no valid yesterday's start price (`StaleAnchor`), for example after
  days without a keeper post.
- **On each basket the guardian can stop the keeper, and with it every open auction, in one transaction.** The six baskets
  have the same keeper key, so stopping it everywhere takes one transaction on each basket. That limits what follows. It
  does not undo a loss that takes seconds.

## Example

The reference prices of asset A and asset B were 100 until today. Today A trades at 105 and B at 100, and the keeper has
posted both prices. The holder of a stolen key posts 100 for A, opens an auction that sells A for B, and fills it when the
auction price is 100% of the reference price. The vault gives A worth 105 and receives B worth 100. It counts a loss of 0.

The same was run on the published source in a local test, with ten assets of equal value and the limits of the deployed
baskets. In each case the prices were level until today, as in the example. Today five of the ten assets moved and the
other five did not. The vault counted a loss of 0 in every case:

| The five assets | Day band | Lost, at market prices |
| --- | --- | --- |
| 5% above yesterday's start price | 10%, 20%, 25% | about 2.4% of the vault's value |
| 5% below | 10%, 20%, 25% | about 2.6% |
| 9% above | 10% | about 4.3% |
| 9% below | 10% | about 4.7% |
| 18% above | 20%, 25% | about 8.3% |
| 18% below | 20%, 25% | about 9.9% |

In these cases the person who fills pays with assets worth 45% to 49% of the vault's value. These are cases, not the
largest possible loss: the daily loss budget is still unused after them.

## Other comments to read with care

- **Basket source, lines 994–998 and 478–480.** They say that auctions can trade an asset once the keeper has marked it on
  two UTC days. The code refuses such a fill at least until the UTC midnight after the second of those days. The decision
  gives the exact time for the new baskets: 2026-12-10 00:00.
- **Index source, lines 16–22.** They describe the qX20 index only. The same file is also the source of qBTC2X, qETH1.5X
  and qVOL, which follow other series.
- **Basket source of the vaults deployed on 2026-10-21** (decision `2026-10-21-testnet-vaults-redeployment`), public on the
  same explorer since 2026-11-12, lines 783–785: "a stolen keeper key cannot bleed the vault past policy". That is not
  true of those vaults. They count the loss of a fill at the keeper's latest reference prices (lines 877–880 of that
  source) and have no day band, so the holder of a stolen key can move a reference price away from the market price and
  trade at it with a counted loss of 0.

This document does not review every comment in these files.

## What does not change

No vault, address, parameter, index rule or line of a record, and no statement of decision
`2026-12-09-testnet-vaults-redeployment`: the five passages are in the source, not in the decision. The decision's list
"Not closed by this change" does not name the loss described here; read this document with that list. The source of the
four index vaults does not contain the five passages. The vaults are on a testnet and hold test assets.

## How to verify

1. The source: `curl -s https://sepolia-explorer.giwa.io/api/v2/smart-contracts/<address> | jq -j .source_code | shasum -a 256`,
   with an address of the six baskets from the column "New address" of the decision's section "Old and new addresses",
   gives the value above (`jq -r` adds a line end and gives another value). In the same answer, `is_fully_verified` is the
   explorer's own comparison with the deployed code, and `verified_at` is the time of publication.
2. The passages: the lines above in that file.
3. The pricing and the count: `fill` (lines 1129–1179), `_lossAnchor` and `_tryLossAnchor` (lines 891–926),
   `_portfolioValueAtAnchor` (lines 873–887), `_chargeDailyLoss` (lines 1185–1202) and `_setRefPrice` (lines 813–834).
   The 15% of one post is `NAV_BAND_BPS` (line 213). The auction price: `_curveFactorBps` (lines 1115–1122) and
   `CURVE_START_PREMIUM_BPS` (line 310). The guardian's stop: `disableKeeper` and `_setKeeper` (lines 1236–1245) and
   line 1135.
4. The limits, as read on 2026-12-23, with `cast call` against `https://sepolia-rpc.giwa.io` on each basket:
   `biddingOpen()` is true, `maxFillLossBps()` is 100, `dailyLossBudgetBps()` is 300, `keeper()` is the same address on
   all six, and `refDayBandBps()` is 1000 on Barbell, 2000 on qX20 and Triens, 2500 on qAI, qDEFI and qREV.
5. The table, by hand, with ten holdings of 100 at yesterday's start prices. Five at 105: the vault is worth 1,025 and
   holds 1,000 after the fills; 25 / 1,025 = 2.4%. Five at 95: 975, then 950; 25 / 975 = 2.6%. Five at 109: 1,045, then
   1,000; 45 / 1,045 = 4.3%. Five at 91: 955, then 910; 45 / 955 = 4.7%. Five at 118: 1,090, then 1,000;
   90 / 1,090 = 8.3%. Five at 82: 910, then 820; 90 / 910 = 9.9%.

## Pinned

| File | Commit / sha256 |
| --- | --- |
| `2026-12-09-testnet-vaults-redeployment` (`trackrecord/decisions.jsonl`) | sha256 `54a24f39ee23a5e93738d2512661f464851dd733ece40a93d949c1ac9f7386b7`, tx `0xab828d4817e37dbdd08ca65919b93446df5ebf73d7f9355682eb71652d733f74`, block 43,458,298, anchored 2026-12-09T08:03:34Z |
| `QuadrixBasketVault.sol` — site repository (private), commit `5c0dfc8a0d4dace197617ca6f5561e034228d8a9` | sha256 `224fb7854eefdce172d1bfa3bb344620bf37da56cc3cc99412e3837fdabbcd02` |
| quadrix-track-record, written against main | `94f2ea8` |
