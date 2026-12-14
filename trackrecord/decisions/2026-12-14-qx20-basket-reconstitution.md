# qX20 basket — registry reconstitution of 2026-12-01

**Decided:** 2026-12-14, on the keeper's reconstitution of 2026-12-01. **Effective on chain:** scheduled on the owner's timelock after this document is anchored, and announced when the timelock executes it, no earlier than 72 hours later (the announcement carries its sha256); executable from the timelock's execution of the announcement + 7 days — `REGISTRY_DELAY` is 7 days and is not shortened. The auctions that move the weights can fill from the third UTC day, counting the execution day as the first (see "Planned auctions"). **Series:** the qX20 keeper book (`keeper/state.json`, reconstituted for 2026-12) and its NAV marks (`keeper/nav-marks.jsonl`); the first mark of 2026-12-01, which carried the reconstitution: level 0.909043, tx `0xa207800b5c2f8eeddc86769e1fa65a834acd35480e9e847b97d1365bf13d2685` on the qX20 NAV vault of that day `0xFd6180b9D0b2C77A2785E32527f8DB20e3Bc7F9c`, which was replaced on 2026-12-08 by `0xeF929BeAd856a29DaFF87dbf39276a98BCF6fBA1` (decision `2026-12-09-testnet-vaults-redeployment`). **Vault:** `0x2B5A56986c23E09b01353b348e0AED06Bb07E173` (GIWA Sepolia, chain 91342), `assetCount` 20 at block 43883727; 21 once the change is executed, 20 once every removal is finalized.

## What enters

| Name | Mock (GIWA Sepolia) | Decimals | Book weight | First reference price on 2026-12-14 (USD × 1e18 per base unit) | Source A | Source B | Apart |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LTC | `0x405138C328445c84B17530D87c37De856984A3A6` | 10 (read from the mock) | 0.30% | `3963000000` | 39.63 | 39.731915100063624 | 26 bp |

The announcement commits the first reference price of each new asset: `announceRegistryChange` takes the price with the address and writes it on chain at once, so holders can read it for the whole notice. Only a new announcement, which restarts the 7 days, can change it before execution. Policy: the keeper commits a price only when two independent sources agree within 2.00% and the mock's `decimals()` on chain equals the value above (a wrong decimal is a 10× price), and only from a plan made on the day the announcement is scheduled on the owner's timelock. The prices above are those of 2026-12-14. The price committed on chain is read from the same two sources on the day the announcement is scheduled on the owner's timelock, by the same rule, and can differ from the table. The timelock holds the call for at least 72 hours, so the committed price is at least 72 hours old when the announcement lands; it is checked against both sources again before the timelock call is executed, and before the change is executed. The committed price is the one in the `RegistryChangeAnnounced` event (`addRefPrices`) and in `refPrice(asset)` while the change is pending. On the execution day the keeper's first post must lie within ±15% of the committed price; every later post must lie within ±15% of the one before it and within ±20% of the asset's day anchor, the price in force before that UTC day's first post (the day band, `refDayBandBps` 2,000 on this vault, fixed at deployment).

## What leaves

| Name | Mock | Vault balance at planning | Already in removal |
| --- | --- | --- | --- |
| RAIN | `0x643F0b8b6D3F1543D622ab265d23d2647f0CC02A` | 4161475256353 | no |

A leaving asset stays in every redemption payout until auctions drain its balance to exactly zero; only then does `finalizeRemoval` drop it, by swap-and-pop, which changes the on-chain order of the remaining assets. The site's creation vector must follow `assets(i)`, not the manifest.

`finalizeRemoval` is called right after the auction that drains the asset. Anything that reaches the vault in between — a transfer from anyone, or the pro-rata slice a creation pays in — is drained again at once (a remainder under $1 is filled at the start of the curve, at most 2% above reference), up to five times; after that the asset is recorded as pending in the session's plan file (`keeper/plans/qx20/`) and drained again in a later session. A pending remainder stays in redemption payouts and does not change the record.

## Membership: RAIN left ranked beyond 23

The qX20 book dropped RAIN and took in LTC at its first run of 2026-12 (2026-12-01, 02:30 UTC). The run did not record the ranking it used. This repository keeps two CoinGecko market listings from either side of that run in its history under `keeper/cg-snapshot/`: `cg-markets-top500-2026-11-30.json` as of commit `5385c6b75115517801699fdf6d5a0fe1401150a0` (2026-11-30 08:45 UTC) and `cg-markets-top500-2026-12-01.json` as of commit `c896c41916c2cde066538e17e63d9b9e7feaee7b` (2026-12-01 16:19 UTC). They keep id and symbol in CoinGecko's market-cap order, not the market caps. With the keeper's exclusion list applied, RAIN ranked 29th on the first and 32nd on the second, and LTC 16th on both.

Both listings put RAIN below 23, so on either of them RAIN left by rank, as the decision anchored on 2026-09-23 (`2026-09-23-qx20-exclusion-list`) describes. Both put LTC 16th, inside the entry rank of 17. The other nineteen incumbents ranked inside 23 on both listings, so with LTC the book came to exactly 20 names and the 20-seat cut removed no one.

## Target weights and the vault today

"Target (book)" is the keeper's book after the reconstitution and "vault" the vault's holdings, both valued at the reference prices the plan sizes its auctions with: each held name's reference on chain when the plan was made, an entering name's first reference. What this session trades: a name is marked when it enters or leaves the registry, when its vault weight is 5 points or more away from its book target (the width of the qX20 drift band, used here as this session's threshold; the qX20 book itself re-weighted every name to its target on 2026-12-01, because its membership changed), or when it is above the 60.00% cap while its book weight is not. A marked name trades its whole block — the whole basket — to the book's weights, because the book re-weights every name of the block when it trades any of them. A block with no marked name is not auctioned.

| Name | Target (book) | Vault | Drift | Action | Auctions aim at |
| --- | --- | --- | --- | --- | --- |
| BTC | 58.32% | 60.90% | +2.6 pt | trade (above cap 60.9%) | 58.32% |
| ETH | 17.68% | 16.69% | -1.0 pt | trade (block: the book re-weighted every name of this block) | 17.68% |
| BNB | 5.81% | 5.56% | -0.2 pt | trade (block: the book re-weighted every name of this block) | 5.81% |
| XRP | 4.87% | 4.57% | -0.3 pt | trade (block: the book re-weighted every name of this block) | 4.87% |
| SOL | 3.33% | 3.13% | -0.2 pt | trade (block: the book re-weighted every name of this block) | 3.33% |
| TRX | 2.57% | 2.43% | -0.1 pt | trade (block: the book re-weighted every name of this block) | 2.57% |
| HYPE | 1.42% | 1.26% | -0.2 pt | trade (block: the book re-weighted every name of this block) | 1.42% |
| ZEC | 1.21% | 1.13% | -0.1 pt | trade (block: the book re-weighted every name of this block) | 1.21% |
| DOGE | 0.74% | 0.69% | +0.0 pt | trade (block: the book re-weighted every name of this block) | 0.74% |
| XMR | 0.63% | 0.60% | +0.0 pt | trade (block: the book re-weighted every name of this block) | 0.63% |
| LINK | 0.54% | 0.50% | +0.0 pt | trade (block: the book re-weighted every name of this block) | 0.54% |
| ADA | 0.46% | 0.43% | +0.0 pt | trade (block: the book re-weighted every name of this block) | 0.46% |
| XLM | 0.43% | 0.40% | +0.0 pt | trade (block: the book re-weighted every name of this block) | 0.43% |
| BCH | 0.36% | 0.34% | +0.0 pt | trade (block: the book re-weighted every name of this block) | 0.36% |
| NEAR | 0.32% | 0.30% | +0.0 pt | trade (block: the book re-weighted every name of this block) | 0.32% |
| LTC | 0.30% | 0.00% | -0.3 pt | trade (add) | 0.30% |
| CC | 0.27% | 0.26% | +0.0 pt | trade (block: the book re-weighted every name of this block) | 0.27% |
| AVAX | 0.25% | 0.24% | +0.0 pt | trade (block: the book re-weighted every name of this block) | 0.25% |
| SUI | 0.24% | 0.22% | +0.0 pt | trade (block: the book re-weighted every name of this block) | 0.24% |
| UNI | 0.23% | 0.23% | +0.0 pt | trade (block: the book re-weighted every name of this block) | 0.23% |
| RAIN | 0.00% | 0.11% | +0.1 pt | trade (remove) | 0.00% |

"Auctions aim at" is what this session's trades reach: the names marked "trade" share the value they hold today in proportion to their book targets, so held names are sold to pay for the entering ones, as the book did on 2026-12-01 (it re-weighted every name to its target).

## The seven-day lag

The qX20 book reconstituted on 2026-12-01; the keeper book carries the new membership and weights from that day. The change was not announced on the qX20 basket of that day; that basket was replaced on 2026-12-08 (decision `2026-12-09-testnet-vaults-redeployment`), and the vault above was deployed with the registry of before the reconstitution, RAIN in and LTC out. The vault above cannot follow on the same day: `announceRegistryChange` fixes the tuple (adds, removes, this document's sha256) and `executeRegistryChange` accepts exactly that tuple only after 7 days — from the timelock's execution of the announcement + 7 days. The vault's owner is a timelock, so the announcement itself is scheduled first and lands no earlier than 72 hours later; the lag runs from the reconstitution on 2026-12-01 to the execution, which comes no earlier than the scheduling of the announcement + 72 hours + 7 days, and the scheduling comes after this document is anchored. Between the two the vault holds the old shape, `navPerShare` keeps tracking the index, and redemptions pay the old shape; the vault holds the old weights until the auctions fill, from the third UTC day, counting the execution day as the first. Only one change can be pending per vault and announcing again restarts the clock, so the tuple above is not to be amended by a second announcement. Over the lag the vault's holdings are on chain and the index is in the keeper book, so the difference between the two can be computed by anyone.

## Auction policy in force

- Every weight change goes through the vault's bounded dutch auctions (keeper opens `openAuction(sell, buy, amount, 1800 s)`; the curve runs from +2% to −1% of the reference over the duration; per-fill floor 100 bp and daily budget 300 bp are the contract's and are not changed).
- Fills by our own bidder are taken at the curve's fair point (`fill` policy `fair`: factor 10,000 to 10,010 bp of the current reference), so our own fills leave share value at current reference prices unchanged and give no gift either way. The loss a fill books against the daily budget (`lossAtRef` in the `AuctionFilled` event) is measured at yesterday's start price, not at the current reference, so a fair fill books a loss when the pair has moved against the vault since then. The one exception is a remainder under $1 of a leaving asset, filled at the start of the curve (at most 2% above reference) so that the removal can be finalized at once. Bidding on this vault is open: any address may fill these auctions anywhere on the contract's curve (+2% to −1% of the reference), so a fill by another bidder can raise or lower share value at reference prices. The contract bounds this from below twice: no fill is priced more than 100 bp under the current reference (the per-fill floor, the end of the curve), and the losses booked in one UTC day, measured at yesterday's start prices, cannot exceed 300 bp of the vault's value at those prices (the daily budget). Each such fill is recorded with its bidder and factor.
- During a session a reference price is re-posted only at the value already on chain (to refresh the v3.1 staleness clock, `maxRefAge` 3600 s); a session never moves a reference, and it refuses to start while any reference is more than 5.00% away from the day's market price or is no longer the reference the plan sized its auctions with.
- Roles as deployed: owner `0xC387f483A4a38C58c746b476340Be7F52b69090A`, keeper `0x8c23D05Ea268a9c183Ee033Cf07cFEc38d0f7902`. Fills are signed by the keeper key, which fills as an open bidder: `biddingOpen` is true on this vault and `isBidder` is false for the keeper key. No separate bidder key is used in this session.

## Planned auctions

| # | Sell | Buy | Sell amount (base units) | ≈ USD at the plan's references (testnet mocks, no market value) | Duration | Note |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | BTC | ETH | 1305702684451 | 6,235 | 1800 s | above cap 60.9% → block: the book re-weighted every name of this block |
| 2 | BTC | XRP | 401398061758 | 1,917 | 1800 s | above cap 60.9% → block: the book re-weighted every name of this block |
| 3 | BTC | LTC | 401009237612 | 1,915 | 1800 s | above cap 60.9% → add |
| 4 | BTC | BNB | 325950384565 | 1,556 | 1800 s | above cap 60.9% → block: the book re-weighted every name of this block |
| 5 | BTC | SOL | 270708489889 | 1,293 | 1800 s | above cap 60.9% → block: the book re-weighted every name of this block |
| 6 | BTC | HYPE | 215184260279 | 1,027 | 1800 s | above cap 60.9% → block: the book re-weighted every name of this block |
| 7 | BTC | TRX | 186769035830 | 892 | 1800 s | above cap 60.9% → block: the book re-weighted every name of this block |
| 8 | BTC | ZEC | 95015864174 | 454 | 1800 s | above cap 60.9% → block: the book re-weighted every name of this block |
| 9 | BTC | DOGE | 57852541725 | 276 | 1800 s | above cap 60.9% → block: the book re-weighted every name of this block |
| 10 | BTC | LINK | 55389102066 | 264 | 1800 s | above cap 60.9% → block: the book re-weighted every name of this block |
| 11 | BTC | XMR | 47035733885 | 225 | 1800 s | above cap 60.9% → block: the book re-weighted every name of this block |
| 12 | BTC | XLM | 37706149776 | 180 | 1800 s | above cap 60.9% → block: the book re-weighted every name of this block |
| 13 | BTC | ADA | 8342015633 | 40 | 1800 s | above cap 60.9% → block: the book re-weighted every name of this block |
| 14 | RAIN | ADA | 701214566158 | 121 | 1800 s | remove → block: the book re-weighted every name of this block |
| 15 | RAIN | BCH | 735188289640 | 127 | 1800 s | remove → block: the book re-weighted every name of this block |
| 16 | RAIN | NEAR | 679886789877 | 117 | 1800 s | remove → block: the book re-weighted every name of this block |
| 17 | RAIN | CC | 631883816077 | 109 | 1800 s | remove → block: the book re-weighted every name of this block |
| 18 | RAIN | AVAX | 574940283028 | 99 | 1800 s | remove → block: the book re-weighted every name of this block |
| 19 | RAIN | SUI | 556863749077 | 96 | 1800 s | remove → block: the book re-weighted every name of this block |
| 20 | RAIN | UNI | 281497762496 | 49 | 1800 s | drains the removal to zero |

The amounts and weights here are those of the plan of 2026-12-14. No auction can fill on this vault until the keeper has posted the reference price of each traded asset on two UTC days (`StaleAnchor` before then): the price a loss is measured at does not exist until then. On the execution day the keeper executes the change and posts LTC's first reference price, and it posts it again each day, so the auctions open from the third UTC day, counting the execution day as the first. On that day the plan is regenerated with that day's references and balances under the same rules, and the session follows that plan; a removal's last slice sells whatever balance remains. The auctions aim at, and the executor verifies against (within what fills inside the fair window and the $1 trade minimum allow), these weights of the traded names: BTC 58.32%, ETH 17.68%, BNB 5.81%, XRP 4.87%, SOL 3.33%, TRX 2.57%, HYPE 1.42%, DOGE 0.74%, LINK 0.54%, ADA 0.46%, XLM 0.43%, BCH 0.36%, UNI 0.23%, XMR 0.63%, CC 0.27%, NEAR 0.32%, AVAX 0.25%, ZEC 1.21%, SUI 0.24%, LTC 0.30%; RAIN drained to zero. The plan's own projection of the weights after these fills at its references agrees with those targets within 0.00 pt (generator tolerance 0.5 pt).

## Pinned

| Item | Value |
| --- | --- |
| Plan file | `keeper/plans/qx20/2026-12-14.json` as generated 2026-12-14T06:14:10.276Z, sha256 `199ec847dfdb3f5ba8200d9ca2a4b30ff24cc2f3a5b17419577020046f8fe358`. Later stages rewrite this path (the plan stage adds the decision id, the announce stage the announce transaction), so the hash is of that earlier version, which stays in the repository history |
| Rulebook | `keeper/rulebooks/qx20.json` sha256 `7dfd518d5a2bff937d0530cbd162b729199813d4b674eb3b4f8e9bf83a1d519e` |
| Book | `keeper/state.json` |
| Prices | A: coingecko (fetched, cached as keeper/cache/cg-markets-top500-2026-12-14.json); B: coinpaprika (fetched, cached as keeper/cache/cp-tickers-2026-12-14.json) |
| Plan run | basket-reconstitution 49225351600 |
| Chain read | block 43883727 (2026-12-14T06:14:03.000Z) |

