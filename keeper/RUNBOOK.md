# qX20 NAV keeper — operations runbook

Current vault: `0x2A165501ddA6e430fF98E82682f53CA8465Bb21f` (2026-09-14 →). Superseded: `0x1d1115b961832dd921be78cf1362a531b69bcaa0` (2026-07-21 → 2026-09-14; NAV frozen at its last mark, redemptions never gated).

The keeper marks the qX20 model book to market and posts the resulting NAV to
`QuadrixIndexVault` on GIWA Sepolia on a six-hour schedule
(`.github/workflows/index-nav-keeper.yml`, cron `17 */6`). GitHub starts the
job late: over the first 90 marks from this repository the gaps between marks
ran 0.1–13.8 h (median 6.1 h), three of them longer than 12 h.

**What a failure means:** the NAV on chain is *stale*, not wrong. The vault keeps
quoting the last posted mark. Deposits and redemptions still work — they just
transact at an old price. A failed keeper run does not lock funds or corrupt
state; the model book only advances when a run succeeds. A *successful* run can
still post a wrong NAV in one case — a constituent without a price, failure
mode 6 below — because the sanity gate only sees the size of the move. (That
is this NAV-tracker keeper. The basket vaults marked by `paper-index.mjs`
defer their marks on a missing price instead — also failure mode 6.)

**How you find out:** a failed run opens (or comments on) a GitHub issue labelled
`keeper-failure`, which emails every repo watcher. A successful run closes it. An
open issue therefore always means "broken right now", not "broke once". There
is no second channel; adding one (a webhook, for instance) would need a step
added to the workflow.

---

## Failure modes

### 1. Sanity threshold — `refusing to post NAV: …% move exceeds ±15%`

This is the designed halt, and it is the one that needs judgement. **The
threshold cannot distinguish a bad price feed from a genuine market crash**, and
it does not try to. It stops and hands the decision to a human.

The run log prints everything needed to make that call:

```
=== KEEPER HALTED — NAV not posted ===
  timestamp     2026-07-22T06:17:03.412Z
  price source  coinpaprika
  onchain NAV   1.043210
  computed NAV  0.834112
  move          -20.04%  (threshold ±15%)
  book          BTC 60.0% @ 61240, ETH 11.2% @ 2980, SOL 4.1% @ 131, …
  rebalanced    false
```

**Diagnosis — the question is always "did the market move, or did the feed?"**

| Signal | Reads as bad feed | Reads as real move |
| --- | --- | --- |
| `price source` | `coinpaprika` (the fallback — CoinGecko was down or throttled, so the run is already on degraded infrastructure) | `coingecko` (primary source healthy) |
| `book` prices | one or two constituents absurd (zero, 10×, stale), rest normal | prices move together in the same direction |
| Independent check | a third venue disagrees with the printed price | a third venue confirms it |
| News | none | a market-wide event |

Check the printed prices against a source the keeper does **not** use — e.g.
Binance or Coinbase spot — before deciding. One constituent being wrong while
everything else is flat is a feed defect, not a crash.

**Resolution**

- *Bad feed* — do nothing. The upstream recovers and the next scheduled run
  posts a correct NAV. Do not override. Close the issue only after a green run.
- *Real move* — override deliberately (below). Note the contract independently
  bounds any single update to ±25%; a larger genuine move converges over
  successive runs rather than in one jump.
- *Unclear* — do nothing and wait for the next run. A stale NAV is a smaller
  problem than a wrong one, and this vault holds test assets.

**Override procedure** (the only way past the gate)

1. Confirm the move against a source outside the keeper's two feeds.
2. Actions → `index-nav-keeper` → **Run workflow** → set
   **`acknowledge_move`** to `true`.
3. The keeper logs `OPERATOR OVERRIDE`, posts the NAV, and writes the override
   into `state.json` (`override: {movePct, priceSource, previousNav}`) so the
   decision is attributable in git history.
4. Append a line to the log at the bottom of this file.

The override is per-run. It never persists, and the scheduled runs are never
able to set it — only a human pressing the button can.

### 2. `all market sources failed`

Both CoinGecko and CoinPaprika were unreachable. No action: the next run
retries. If it persists for more than ~24h (4 runs), add a third source to
`fetchMarkets()`.

### 3. `KEEPER_PK not set`

The repository secret was deleted or rotated. Re-add `KEEPER_PK`. This key is a
testnet burner that holds only GIWA Sepolia gas; it has no authority over the
managed vault and cannot move user assets. It does sign every on-chain write in
this repository: qX20 marks (`setNav`, bounded by the contract's ±25%), the
daily record anchors (`track-record.yml`), decision anchors
(`anchor-decision.yml`) and the QBV v3 `accrueManagementFee` poke. The watchdog
derives the anchoring account from it. Rotating the key therefore changes the
address every future anchor is sent from: past anchors stay valid on chain,
but the series would from then on be anchored from two accounts, and the
watchdog's gas check moves to the new one.

### 4. Transaction reverted

Gas, nonce or RPC. The contract's ±25% bound cannot be the cause when the
script is what sent the transaction: the script's own ±15% gate stops first,
and past it (operator override) the script clamps the NAV to ±24% before
sending. A bound revert therefore means someone sent `setNav` outside this
script. For the ordinary case, check the keeper address's ETH balance on the
GIWA Sepolia explorer and top up from the faucet.

### 5. `git push` failed on "Commit model state and the mark ledger"

The NAV was posted on chain but neither `state.json` nor the new
`nav-marks.jsonl` line was committed. Two consequences:

- The model book will be recomputed from the previous state on the next run
  and will disagree with the posted NAV. Re-running the workflow converges
  within one run.
- The ledger line for that mark is lost **permanently** unless it is restored
  by hand: the next run checks out a fresh tree, and nothing re-derives the
  ledger from the chain. Before re-running, copy the mark line from the failed
  run's log (the script prints `nav <from> -> <to>` and the tx hash) and
  append it to `keeper/nav-marks.jsonl` in a commit of its own, so that the
  ledger's `navFrom` still equals the previous line's `navTo`.

This is the one failure mode where the on-chain state ran ahead of the
repository state — the `concurrency: keeper` group exists to keep two runs
from racing into it. It happened twice, on 2026-10-12 at 16:48 UTC (run
38271905510, issue #7) and on 2026-10-13 at 14:27 UTC (run 38412548218,
issue #8). Each scheduled run worked on a main commit older than main's tip
(`f1e5155`, then `a627663`; other workflows had pushed to main after it), so
the keeper's plain `git push` was rejected. Commits `2493c6c` and
`83452ff` (2026-10-14) replaced the plain push with a fetch, rebase and retry
loop, and gave a push-only failure its own alert. The two lost ledger lines
were restored by hand on 2026-10-27, in a commit of their own, from the runs'
logs and checked against their transaction receipts. Their
`postedAt` is the runner's log time of the keeper's `nav` line, and their
`priceSource` is `null`, because the log does not print it. With them, every
ledger line's `navFrom` equals the `navTo` of the previous line for the same
vault.

### 6. Constituent without a price

**NAV tracker (`keeper/update-nav.mjs`) — posts without it.** The keeper
prices the book from the top-60 market feed. A held constituent that drops out
of that feed (rank, delisting, a ticker collision — prices are keyed by
ticker, so two coins with the same symbol overwrite each other) is logged as
`constituents without a live price (dropped)` and **left out of the
valuation**. The run does not fail. If the resulting NAV moves less than 15%
it is posted, low by that constituent's weight. Its own drift check is `NaN`,
so it does not trigger a rebalance; but any rebalance that does happen while
it is missing — another name crossing the band, or the monthly
reconstitution — rebuilds the book from priced names only, and the name and
its value leave the book. Otherwise the next run that sees a price again
restores the value. This is qX20's rule as it stands (rulebook §9: a missing
price is valued at 0; the carry-then-zero draft is an open question), so the
keeper is not changed. Treat the warning as an alert: check the ledger for a
dip that coincides with it, and if the coin is genuinely gone from the
universe, wait for the monthly reconstitution or re-run after the feed
recovers.

**Basket vaults (`keeper/paper-index.mjs`, every leg) — defer the marks
(2026-09-30).** A basket's `navPerShare` is the whole book at today's prices,
so a name with no usable price (a finite number above zero) cannot be left out
of it — before this change a missing BTC would have walked the qX20 basket
down 59% in six band steps. If any name of the book being marked has no usable
price in the day's pull, the leg posts **nothing** to its basket vault that
run: no `setNav`, no `setRefPrice`, no registry diff. It logs

    qX20 basket marks DEFERRED — no usable price today for BTC: nothing posted to the basket vault this run, …
    markDeferred {"markDeferred":"missing-price","policy":"freeze","index":"qx20","date":"…","missing":["BTC"],"marketsSource":"…","retry":"next run"}

plus a workflow warning and a line in the job summary, and **exits 0**: a
deferral is not a failure, so the later steps still run and no
`paper-index-failure` issue is opened (the same as a reconstitution deferred
under `freeze`). The vault keeps its last marks; auction fills against a
reference older than `maxRefAge` fail closed, exits are unaffected. The next
run tries again.

- qX20: the whole leg is the mark, so the whole leg waits.
- qREV, qDEFI, qAI: only the vault post waits. The record line is still
  written and anchored, and it still values the unpriced name at 0 (log:
  `no live price today — valued at 0 in today's level`) — that is the
  rulebooks' §9 as implemented, not the marking leg's to change.
- Barbell, Triens: the daily record and its basket marks carry the last known
  price for up to three runs (rulebook §9, "Sleeve indexes" below) — not
  changed here. Only a re-post (a second run on a day that already has a
  record) defers.

Nothing alerts on a deferral that repeats — the watchdog reads the NAV
tracker's ledger, not the basket vaults — so read the warning in the day's
run. One day: nothing to do. Several: the feed has lost the name (a ticker that
differs on the CoinPaprika fallback, a delisting); fix the feed side, never
the book. To rehearse the path on real data:
`PAPER_INDEX_TEST_DROP_SYMBOL=BTC node keeper/paper-index.mjs --index qx20 --dry-run`
(dry run only; without `--dry-run` the variable is ignored, with a line saying
so).

### 7. Basket mark failed after the record — `basket marks FAILED after record #N was written and anchored`

Every record-writing leg of `keeper/paper-index.mjs` (qREV, qDEFI, qAI,
Barbell, Triens) runs in this order since 2026-10-01: record line → state →
anchor → basket marks (`markAfterRecord`). A basket mark that throws — a
reverted `setNav` / `setRefPrice` (`… reverted on chain (tx …)`), a failed
GIWA RPC read inside `keeper/basket-mark.mjs`, a NAV the band steps cannot
reach — therefore comes after the line and its anchor are on disk. A refused
reference post no longer stops the marks part-way (2026-11-29): that asset is
left for the day, every other asset is posted, and the throw comes at the end
of the marks naming each refused post (`N reference post(s) refused — …`).
On a day-band vault a move bigger than the band is not a refusal: the keeper
posts the band's edge and finishes the move on the next UTC day. The leg
logs

    qREV basket marks FAILED after record #15 was written and anchored: …
    markFailed {"markFailed":true,"index":"qrev","date":"…","seq":15,"recordWritten":true,"anchored":true,"error":"…"}

plus a workflow error annotation and a line in the job summary, and **exits
1**. In `.github/workflows/paper-index.yml`:

- the later legs still run (`!cancelled()`), each with its own line, anchor
  and marks;
- "Commit records" commits every line, state and anchor entry written;
- the job fails and the `paper-index-failure` issue opens.

What is lost is that run's marks only. Steps that landed before the failure
stay on chain — a band-stepped `setNav` can stop part-way — and the vault
keeps them. To re-post, start a **new** run the same UTC day (Actions →
`paper-index` → **Run workflow**, on `main`, after "Commit records" of the
failed run has pushed): a run on a day that already has a record re-posts the
marks only, with no second line and no second anchor. Do not edit or
re-append the record.

Do **not** use "Re-run jobs" on the failed run. A re-run checks out the commit
the failed run started from, which does not have the day's line: the keeper
would compute a second line for the day and send a second anchor, and the
push would then fail on the rebase — an anchor on chain for a line that is
not in the record. The keeper finds an existing line only by reading the last
line of `trackrecord/record-{index}.jsonl` in its checkout; it does not read
the chain or `anchors-{index}.jsonl`.

Before 2026-10-01 the anchor came after the marks: a mark failure left that
day's line committed without an anchor, and the failed step skipped every
later leg, which then had no line for that day. No line in
`record-{qrev,qdefi,qai,barbell,triens}.jsonl` lacks an anchor (checked
2026-10-01).

Unchanged — **the anchor itself fails** (gas, a nonce race past five tries,
RPC): the leg exits 1 with the line and state on disk and no anchor entry.
"Commit records" still commits them, and `scripts/verify.mjs` then reports
`no anchor for this record` for that seq. Since 2026-11-16 the next run of
that leg with `--anchor` and the key — a same-day re-run or the next
scheduled run — anchors every line without an anchor entry before its own
work (`keeper/late-anchor.mjs`; the entry carries the line's own date, and
the anchor's block time shows how late it came). A late anchor that fails
is reported, the leg exits 1, and its own line is still written and
anchored; the run after tries the old line again. Before that, nothing
anchored such a line later (Triens #53, 2026-11-16). The
anchor and the marks use the same GIWA RPC, so an RPC outage fails the anchor
before any mark is tried. The N1Q record (`scripts/track-record.mjs`,
`track-record.yml`) has no basket mark; there a failed anchor also skips the
commit step, so that day's line is not committed at all.

### 8. Reconstitution stopped — `no weekly supply points within 10 days of …`

qREV and Triens, on a reconstitution day only. A name whose registry entry says
`market_data_fallback: false` (AERO, since its move to a new contract) has no
usable point in `keeper/supply/supply-weekly.json`. The leg exits 1 before it
writes a record, the state is untouched, and the other legs still run. Read the
missing Sunday points of all thirteen names (`keeper/supply/README.md`, "Points of
2026-09-20 to 2026-12-27"; AERO by the formula in "AERO"), add them to the file,
push, and start a new run the same UTC day. Do not remove the
flag to get past it: the fallback reads zero issuance for this name. The point of
2026-12-27 serves runs up to 2027-01-06; the series needs new points before every
later reconstitution, the next on 2027-04-01, held or not: being a candidate is
enough to stop the run.

The other twelve names with weekly points (AAVE, CAKE, CRV, CVX, EUL, GMX, LDO,
PENDLE, SKY, SYRUP, UNI, VVV) do not stop the run when their points are old. They
take the market-data fallback, and the record line says so in `issuanceSource`.
Continue all thirteen together in the week before a reconstitution, none alone, by
the README's section "Points of 2026-09-20 to 2026-12-27".

---

## Index baskets — marking the basket vaults

Each index (qX20, qREV, qDEFI, qAI, Barbell, Triens) has a basket vault on the
GIWA Sepolia testnet (`QuadrixBasketVault`) holding one mock per constituent;
the keeper marks it daily — the five paper indexes from the index record, qX20
from its model book `keeper/state.json` (`keeper/basket-mark.mjs`, run from
`paper-index.mjs`; `docs/paper-index.md`, "Basket marking"). While a
rulebook's `basket.vault` is null the leg logs that chain writes are skipped
and posts nothing. With it set, the same `KEEPER_PK` signs `setNav` and
`setRefPrices` on the basket vault, and `setRefPrice` when a refused batch is
retried asset by asset. The list in failure mode 3 does not name these
basket-vault writes.

### During a rebalance: re-mark often, short auctions

A rebalance is the one time the vault trades, and it trades only through
dutch auctions priced off the keeper's reference prices. v3.1 refuses a fill
whose reference is older than `maxRefAge` (default one hour). So while any
auction is open:

1. **Re-mark often.** Run `node keeper/paper-index.mjs --index <index>` again
   as often as the auction needs — a re-run on a day that already has a
   record skips the record and only re-posts the marks. An unchanged price
   re-posted still refreshes the reference clock. Do not raise `maxRefAge` to
   avoid re-marking: a wide window is a wide window for a bidder too.
2. **Short auctions.** Open auctions with a duration well inside the
   re-marking cadence, and re-open rather than extend. The curve runs from
   +2% to the floor (−`maxFillLossBps`) over the duration; a long auction
   against a stale reference is the case the guard exists for.
3. **Order of a reconstitution.** The keeper's `pending-registry-{index}.json`
   lists the change. A human writes the decision document, anchors it
   (`anchor-decision` workflow), and calls `announceRegistryChange` with its
   sha256 (owner key). Seven days later anyone calls `executeRegistryChange`.
   Then the keeper opens auctions: sell the leaving asset for members until
   its balance is zero (`finalizeRemoval`), post a first `setRefPrice` for the
   entering asset, and buy it from the overweight members. Redemption pays the
   old shape until `finalizeRemoval` and the new shape after; nothing about it
   is paused at any point. The tools and the dispatch order are in
   "Basket reconstitution — tools" below.
4. **Daily loss budget.** Fills below reference draw on `dailyLossBudgetBps`;
   when the stage stops on a fill of ours refused for it
   (`DailyBudgetExceeded`), it first cancels the auction if it is still open,
   and the trade waits for the next UTC day (a failed cancel and a same-day
   re-run: below). That is the policy working; do not loosen it
   mid-rebalance. On a day-band vault our own fair fills can draw on it too,
   since `lossAtRef` is measured at yesterday's start prices: a fair fill
   books a loss when the sell leg's reference fell against the buy leg's
   since then. Each fill's loss is floored at 0; gains do not offset losses
   within the day. The contract refuses a fill past the budget: the keeper's
   simulation of the fill reverts with `DailyBudgetExceeded`, the fill is not
   sent, and the auctions stage cancels the auction and stops at that step
   (the trade's re-posts and its `openAuction` were sent). If that cancel
   fails, the message says to treat the auction as still open: until its
   duration ends or it is cancelled, any bidder the vault admits can fill it
   within the budget left, anywhere left on its curve down to the floor. The
   keeper can cancel it by hand with `cancelAuction`; a live re-run of the
   auctions stage with the same plan cancels it too, once it is past the
   stage's first checks. When another fill uses up the budget between the
   simulation and the block, our fill is mined as a revert instead. If that
   fill was in this auction, the run records it and tries what is left, if
   anything (see "A race" below); otherwise the stage cancels the auction and
   stops at that step the same way. Once a fill of the day has fixed the
   base, what is left of the day's budget cannot grow that UTC day while
   `dailyLossBudgetBps` is unchanged and shares stay outstanding: the base
   stays fixed and the day's booked loss only grows. The start prices do not
   change within a UTC day either, so a re-run on the same UTC day that opens
   this trade again (round 1 skips a trade with a recorded fill) meets the
   same refusal there unless that trade's own charge comes out smaller than
   at the refusal — for example when shares were created in between (the
   charge is scaled per share) or the fill lands a few bp higher in the fair
   window (it pays more). (A refused fill fixes nothing: when it was the
   day's first, each try counts the base again from the references fresh at
   that moment.) Wait for the next UTC day and a plan made that day. Before
   an auction day, estimate the session's loss at yesterday's start prices
   (each planned trade's sell amount at the sell leg's start price less its
   buy amount at the buy leg's, each floored at 0) against the day's budget:
   `dailyLossBudgetBps` of `budgetValue`. The contract fixes `budgetValue` at
   the day's first fill, at yesterday's start prices, and counts only the
   holdings whose reference is then no older than `maxRefAge` and that have a
   loss anchor — so the day's budget can be far below `dailyLossBudgetBps` of
   the whole vault when few references are fresh at that fill.
5. **Log every override** in the table below, as for the NAV keeper.

The paper record does not wait for any of this: the level moves on day 0,
the vault follows over the week, and the gap is a stated tracking difference.

### Basket reconstitution — tools

| Step | Tool (workflow) | Signs with |
| --- | --- | --- |
| whitelist a separate bidder | `keeper/set-bidder.mjs` (`basket-recon-setup`, task `set-bidder`) | owner (`KEEPER_PK`); bidder = `BIDDER_PK`'s address |
| deploy the entering mocks | `keeper/deploy-mocks.mjs` (`basket-recon-setup`, task `deploy-mocks`) | `KEEPER_PK`; inventory to the bidder |
| plan | `keeper/basket-plan.mjs` (`basket-reconstitution`, stage `plan`) | reads only |
| decision draft | `node keeper/gen-recon-decision.mjs --index <x> --date <d>` (local; add `--day-band` when the vault has a day band — `refDayBandBps` on chain — so the fill sentences say `lossAtRef` is measured at yesterday's start prices) | — |
| announce … verify | `keeper/basket-recon.mjs` (`basket-reconstitution`, stages) | owner/keeper; fills by the bidder |
| announce when the owner is a timelock | `keeper/basket-recon.mjs --stage announce --timelock-out <file>` (local dry run), then the timelock ("When the owner is a timelock" below) | the proposer schedules; anyone executes |

Every tool is a dry run unless `live` is ticked and `confirm` is `EXECUTE`.

- **What a session trades (block rule, planner change of 2026-10-01).** The
  book re-weights every name of a block when it trades any of them, so the
  plan does too: an add, a removal not yet in removal on chain, a name 5
  points or more off its book weight, or a name over the cap while its book
  weight is not, makes every name of its block trade to the book's weight —
  the whole basket for qX20, qREV, qDEFI, qAI; the Quality sleeve for Triens
  unless the sleeves reset (then every name). The block's own value pays for
  the entering names. A remnant already in removal does not open a block.
  Expect more auctions than before (2026-10-01 plans: 22 · 14 · 15 · 11 · 8
  for qX20 · qREV · qDEFI · qAI · qTRI), about 20 minutes each one at a time.
- **Order on the day: mark, then plan, then the session.** The plan sizes
  every auction at the references on chain (`chainRefAtPlan` per name; the
  day's market price stays in `planRefPrice` for the 5% guard). The auctions
  stage refuses if any reference moved since the plan ("regenerate the
  plan"): let the daily run finish, run `plan`, then `day7` right after; if
  it refuses, run `plan` again and dispatch again.
- **Verification.** A traded name passes when it is within the bound fair
  fills allow of its trade target — fair window × (value bought into it + its
  weight × all bought) / vault value + traded names × $1 / vault value
  (`residualBound` in `basket-recon.mjs`) — not within the 5-point tolerance,
  which let a whole entering name through.
- **Resuming after execute.** A plan made after the registry change was
  executed (the manual path under "Someone else executed") sees no add; tick
  `reweight_block` on the plan stage (`--reweight-block`) so the session
  still trades the block to the book. The flag is written to the plan's
  notes.

- **Mocks.** One mock per entering name *and basket* — the deployed convention
  (no two vaults share a mock; NEAR entering three baskets gets three). The
  output `keeper/mocks/{date}.json` is keyed by index and is what the plan
  stage's `mocks` input takes. The bidder receives twice the vault's target
  holding of each new mock, because the auctions sell it into the vault.
- **Bidder log.** `setBidder` emits no event; every transaction is appended to
  `keeper/bidder-log.jsonl` with its block and the `isBidder` read-back.
- **Removals (option K).** A drain fill is followed at once by a balance read
  and `finalizeRemoval`, not by the remaining auctions. If anything reached the
  vault in between — a one-unit transfer from anyone, or a creation, which
  pays in a pro-rata slice of the leaving asset — the remnant is re-drained at
  once from the live balance (under $1: filled at the curve's open without
  waiting, at most 2% over reference on less than $1, no loss at the current
  references), up to five times, then the asset is written to the plan's
  `finalizePending` and the run continues. The auctions stage, `finalize`
  and `verify` print it as **PENDING** and exit 0; the workflow summary shows
  the PENDING lines.
  Nothing is lost while it waits — redemptions pay the remnant pro rata and
  the record is unaffected — and re-running the `auctions` stage drains and
  finalizes it: the same UTC day with the same plan, or on a later day after
  a new `plan` (a later plan has no auction for a remnant under $1; the
  stage drains whatever is still in removal even with nothing planned). A
  remnant of $1 or more is not PENDING: it is drained like any other, and if
  it cannot be the stage fails as before. One case still stops the run with
  an error instead of PENDING: a transfer that lands after the zero balance
  was read and before `finalizeRemoval` is mined (the simulation or the
  receipt reports `RemovalNotDrained`). Re-run the `auctions` stage; it
  resumes after the fills already recorded and drains the remnant.
- **Fill size.** A fill takes the smaller of the auction amount and the
  vault's balance at that moment; a redemption in the window shrinks the fill
  instead of reverting it, and the unfilled rest is cancelled.
- **Gas limits.** Every transaction `keeper/basket-recon.mjs` sends has a
  fixed gas limit from its `GAS` table, and is simulated with that same
  limit first (the other tools keep their own limits). A limit that is too
  low for the vault's state now refuses before that call is sent: "… is not
  sent — simulated as … with its gas limit N it fails (…), and without a
  limit it passes; the node estimates M gas for it". The run does not raise
  a limit. When M is above N, raise that call's line in `GAS` above the
  estimate with room to spare (the table keeps at least 1.4 times the
  largest number measured), change the value that
  `keeper/test/recon-gas-limit.test.mjs` pins with it, and, once that change
  is on main, start the stage as a new run ("Re-run jobs" checks out the
  failed run's commit: the old limit and the old plan file). When the
  message gives no estimate, or one that is not above N, the first failure
  may be the node's and not the limit's: run the stage again first. "… would
  revert as … — NAME" is the contract's own refusal: the call fails without
  the limit too, and raising `GAS` does not help. "… would fail as … with
  its gas limit N — …; whether the contract refuses it or the limit is too
  low could not be read" means the simulation with the limit failed — the
  call failed, or the node refused that request too; the reason is in the
  message — and the simulation without the limit settled nothing (no node
  ran it, or the node's answer was an error of its own): run the stage
  again. If it stops there again and the reason reads as out of gas or as a
  revert without a name, raise that call's line in `GAS`. "… is not sent —
  the node turned … away …" says nothing about the call or its limit: see
  **When the node turns requests away** below. When the refused
  call is a fill, the stage cancels its auction before it stops, as for any
  refused fill; the re-posts and the `openAuction` before it were sent. When
  the refused call is a re-post that follows the `openAuction`, the stage
  stops with the auction open: until its duration ends or it is cancelled,
  any bidder the vault admits can fill it. A live re-run of the auctions
  stage with the same plan cancels it, once it is past the stage's first
  checks; the keeper can also cancel it by hand with `cancelAuction`. A dry
  run does not check the fill's limit: it does not simulate the fill, whose
  auction is not open. Two cases are not refused before the send: a call
  without a return value (every call of the tool but `openAuction`, `fill`
  and `approve`) whose simulation with the limit is answered by a node that
  has not got the block yet, and a call whose need grows between its
  simulation and the block it is mined in (a fill simulated before 00:00 UTC
  and mined after it can be the new day's first). A transaction that passed
  its simulation and is mined as a revert with `gasUsed` at its limit — all
  of it, or all but the 1/64 a failed inner call hands back — reads
  "reverted on chain (…) — out of gas: …": the vault's rules did not refuse
  it, and the fix is the same. When a run stopped before it recorded the
  receipt of such a transaction, the next run that has its plan file (a job
  that was cancelled, or stopped at GitHub's 6-hour limit, commits none)
  logs "earlier tx … was mined in block …, reverted (out of gas: it used its
  gas limit of N)" and goes on: the transaction changed nothing on chain,
  and the stage makes the call again (a fill in a new auction), simulated
  with the limit first. Each `sent` entry records the limit (`gasLimit`).
  The dearest call is the first fill of a UTC day on a day-band vault: it
  fixes the day's loss budget, so it reads every registry asset and prices
  every holding whose reference is no older than `maxRefAge` at its loss
  anchor — about 17,700 gas for each holding that was also posted that day,
  about 10,500 for a holding whose reference is older, about 8,200 for an
  asset the vault does not hold. Measured on a fork of GIWA Sepolia on
  2026-12-22 (qX20, day-band vault, mock tokens); "needs" is the lowest gas
  limit the call passes with: the gas it uses, plus the refund where the
  call earns one (a full fill, an execute, a finalize).

  | Call | State | Needs | `GAS` |
  | --- | --- | --- | --- |
  | fill, first of the day | 21 assets, every reference fresh and posted that day; the vault's first fill; the buy asset not yet held; a bidder without the sell token and with a finite allowance; a loss booked | 591,693 | 897,000 |
  | fill, first of the day | 20 assets, all held, every reference fresh and posted that day; the vault's first fill; a bidder without the sell token; a loss booked | 555,214 | 870,000 |
  | fill, first of the day | 21 assets, 70 minutes after the mark: only the two legs fresh; the vault's first fill; the buy asset held, one other asset not; no loss booked; a bidder that holds the sell token | 396,721 | 897,000 |
  | fill, later the same day | 20 assets; the day's first booked loss; the buy asset held; a bidder that holds the sell token | 144,010 | 870,000 |
  | setRefPrice | an asset's first reference, 1% away from its committed price | 106,557 | 160,000 |
  | setRefPrice | the first post of an asset's second day, the price unchanged on both days; the first post of a later day, the price changed | 89,457; 60,869 | 160,000 |
  | setRefPrice | a re-post the same day, the price unchanged | 41,382 | 160,000 |
  | openAuction | the vault's first auction; a later one | 150,235; 133,135 | 220,000 |
  | cancelAuction | | 32,605 | 220,000 |
  | executeRegistryChange | one add, one remove | 122,493 | 240,000 |
  | announceRegistryChange | one priced add, one remove | 112,411 | 275,000 |
  | finalizeRemoval | 21 assets, the asset at index 8 | 105,025 | 304,000 |

  A post that changes the price needs 2,800 more than one that keeps it
  (103,757 and 106,557 for a first reference; 58,069 and 60,869 for the
  first post of a later day); a changed price was not measured on an asset's
  second day or on a re-post the same day. A vault with other code or other
  tokens needs its own measurement before its first session: on a fork, the
  lowest gas limit each call in `GAS` passes with.
- **Announce checks.** The announce stage refuses a tuple with the same
  address twice (in adds, in removes, or in both — the contract accepts it at
  announce and refuses it at execute forever) and any add or remove whose
  chain `symbol()` is not `m{SYMBOL}` of the plan; the dry-run log ends with a
  `checks:` line saying both held. Read it before the live dispatch.
- **Someone else executed.** `executeRegistryChange` is open to anyone once
  the seven days have run. If the execute stage (or `day7`) finds nothing
  pending and every add already in the registry and every remove in removal,
  it says who executed (the tx, searched in the last 100,000 blocks), records
  it in the plan and goes on with first-prices; `day7` completes. With
  nothing pending and the registry NOT changed, it still refuses ("announce
  first"). The desk must read the chain registry by then (`staging/basket-recon`
  in the site repository): the creation vector changes length at execute,
  whoever calls it. This covers an execution AFTER the day's plan was made.
  If someone executes BEFORE the day-7 plan, the planner refuses ("…says
  adds [X] … but the book vs the registry says adds [] … resolve before
  planning"): the work order no longer matches the registry. By hand, in
  this order: add the new mocks to the rulebook's `basket.assets` (address
  and decimals from `keeper/mocks/{date}.json`) so the daily mark posts
  their first references through its two-source gate, remove
  `keeper/pending-registry-{index}.json`, then `plan` and `auctions` →
  `finalize` → `verify`.
- **Decision documents.** `keeper/gen-recon-decision.mjs` names the file by
  the plan's date and states the reconstitution date (the work order's)
  separately. Anchor a document on the UTC day in its file name: that date
  becomes `effectiveFrom` in `trackrecord/decisions.jsonl`, the live record
  line of a day carries every decision effective by then, and a document
  anchored later than its date would be missing from a line already written
  (`verify.mjs` would fail it for good). `scripts/anchor-decision.mjs`
  refuses a back-dated file, a file with the DRAFT or TO FILL line, one
  that still says `_to be deployed_`, and one with any other draft banner or
  unfilled value (⟦ ⟧ ⟨ ⟩ 〔 〕 ［ ］ {{ }}, TODO / TBD, XXX, a bare `0x…`, a
  YYYY-MM-DD date, an empty sha256 — the full list is in `scripts/decision-guard.mjs`); it names
  each line it refused. `node scripts/decision-guard.mjs <file>` runs the same
  check without a key. If the day has passed, run the `plan` stage again and
  regenerate the draft that day.
- **After the session.** The same day, on main: add each new mock to the
  rulebook's `basket.assets` (the daily mark prices only what the rulebook
  names — an unlisted registry asset is "not posted" and its reference goes
  stale), drop a finalized removal from it (keep one that is PENDING, so it
  stays marked), and remove `keeper/pending-registry-{index}.json` (the
  planner refuses a work order that no longer matches the registry).
- **Day-band vault: from the execution day to the auction day.** On a
  day-band vault (`refDayBandBps` on chain) every fill leg needs a loss
  anchor, so an asset admitted on UTC day D is traded from D + 2 at the
  earliest: `day7` runs execute and first-prices on D, logs "auctions: not
  today" and stops without failing, and the `auctions` stage refuses ("no
  loss anchor yet") until then. The stage asks this of both legs of every
  planned trade and of every asset in removal. One kind of leg is skipped,
  and a log line names it: a leg that was in the registry when the plan was
  made and is no longer in it when the stage reads the vault.
  `finalizeRemoval` deletes the anchors of the asset it drops, so without
  the skip a re-run of the plan that sold it would be refused every time.
  Because an add is traded from D + 2 at the earliest, two steps of "After
  the session" (2 and 3 below) come before the session, on main:
  1. On D, give the plan stage the same `mocks` input as the plan that
     announced (`keeper/mocks/{date}.json`) when the work order
     (`keeper/pending-registry-{index}.json`) has no address for an add; the
     planner otherwise refuses ("address null differs from the announced
     …").
  2. Before the daily mark of D + 1, add each new mock to the rulebook's
     `basket.assets`. The daily mark (`keeper/basket-mark.mjs`) posts only
     the registry assets the rulebook names; a missed post moves the first
     day with a loss anchor later.
  3. After execute and before the auction day's plan, remove
     `keeper/pending-registry-{index}.json`.
  4. On the auction day: the daily mark, then `plan` with `reweight_block`
     (it sees no add; "Resuming after execute"), then the `auctions` stage.
     Start the session so that its first fill lands within `maxRefAge` of
     the daily mark (under the `fair` policy our first fill comes about two
     thirds into the first auction: 1,140–1,205 s of a 1,800 s auction at
     `maxFillLossBps` 100 and the keeper's default 10 bp fair window): the
     day's loss budget counts only the holdings whose reference is no older
     than `maxRefAge` at the day's first fill, and the session re-posts only
     the two legs of each trade. That first fill is also the dearest
     transaction of the session, and dearest when every reference is fresh
     (**Gas limits** above).
- **Rehearsal.** `node keeper/rehearse-day7.mjs --date <today>` forks GIWA
  Sepolia on a local anvil and runs the day's real work orders through every
  tool above (set-bidder, deploy-mocks, plan, draft, announce with its
  guards, seven days, day7 with a separate bidder), then the option-K cases
  from a snapshot: a donation or a creation or a redemption inside the drain
  window, donations between the drain and the finalize (three times; every
  time → PENDING), a third party executing first, and a run with no
  interference against the tool as it was before K (`--main-recon <file>`).
  Local only — it refuses to run under Actions. It needs the day's
  `keeper/cache/` (run the planner once first). At present (2026-12-23) it
  stops at an import: it copies `basket-recon.mjs` without three modules
  that file has loaded since 2026-11-16, 2026-12-07 and 2026-12-23
  (`nonce-race.mjs`, `basket-mark.mjs`, `patient-http.mjs`).

### Two vault shapes — announce with or without first prices (2026-10-13)

The planner and the executor read the vault's code before they act
(`detectVaultAbi` in `keeper/basket-plan.mjs`: the announce selector and the
event topic) and use the call of that shape. A code with neither shape, or
both, is refused.

| | `unpriced-adds` — the index baskets deployed before 2026-10-01 | `priced-adds` — a vault built from the hardened source |
| --- | --- | --- |
| announce | `announceRegistryChange(adds, removes, sha)` | `announceRegistryChange(adds, addRefPrices, removes, sha)` |
| event | `RegistryChangeAnnounced(adds, removes, sha, eta)` | `RegistryChangeAnnounced(adds, addRefPrices, removes, sha, eta)` |
| tuple order | the plan's order | adds and removes ascending by address (else `NotAscending`) |
| first price of an add | band-free `setRefPrice` after execute (first-prices) | committed at the announcement; first-prices posts today's price within ±15% of it |

`pendingRegistryChange` is `keccak(adds, removes, sha)` on both: the prices
are not in the hash, and `executeRegistryChange` is the same call.

- The plan records the shape (`vaultAbi`). The executor reads the shape
  again and refuses a plan made for the other one ("regenerate the plan").
  A plan without `vaultAbi` counts as `unpriced-adds`.
- `addRefPrices[i]` is the plan's `firstRefPrice` of that add: source A (the
  CoinGecko snapshot of the plan date) at the deployed mock's decimals. The
  two-source gate (A and B within 2%, decimals read from the mock) runs at
  the announce stage, and announce refuses a plan not made today
  (`--allow-plan-date` for a rehearsal). On a `priced-adds` vault: run
  `plan` with the decision, then `announce`, on the same UTC day.
- While the change is pending, the committed prices are on chain
  (`refPrice(add)`). The day-7 plan reads them into `adds[].committedRefPrice`
  and writes a "committed-price band" note when today's price is more than
  ±15% away; `day7` then refuses before execute. Only a new announcement
  (seven more days) changes a committed price.
- After execute an add holds its committed price but has never been posted
  (`refPriceUpdatedAt` 0). The auctions stage refuses until first-prices has
  run, and first-prices posts even when today's price equals the committed one.
- The ABI is inline in `keeper/basket-plan.mjs` (`ANNOUNCE_ABI`,
  `vaultAbiFor`); no build artifact of the vault is read, so an artifact file
  that changes after a deploy changes nothing here.

### When the owner is a timelock (2026-10-23)

`announceRegistryChange` is the only owner call of a reconstitution:
execute and finalize are open to anyone, first prices and auctions are the
keeper's, and fills are open once bidding is open. When the vault's owner
is a `TimelockController`, the keeper cannot announce, and the stage
refuses as before. The announcement then goes through the timelock:

1. On the day of the plan (UTC), after the decision document is anchored and
   the plan carries it: `node keeper/basket-recon.mjs --index <x> --stage
   announce --plan <plan> --timelock-out <file>`. A dry run: every check of a
   live announce runs (decision, tuple, decimals, symbols, the two-source
   gate on a priced-adds vault, a plan made today), the call is simulated
   from the owner, and the file gets the target, value 0, calldata, the
   tuple keccak and the committed prices. Nothing is sent and the plan is
   not changed.
2. The same UTC day, the timelock's proposer schedules exactly that call
   (target, value 0, calldata, predecessor 0) with the timelock's delay.
3. After the delay, anyone executes it. Shortly before the call becomes
   executable, the committed prices are checked against both sources again;
   outside the contract's ±15% band of today's price, the proposer cancels
   it before it becomes executable (execution is open to anyone) and a new
   plan is scheduled — the first post after execute would revert otherwise.
   A stale committed price moves no value: the add holds no balance until
   the auctions buy it, and the auctions need a fresh in-band post first.
4. Then dispatch stage `announce` live: the change pending on chain hashes
   to the plan's tuple, so the run adopts it into the plan (`adopted`, with
   `via` = the timelock and `signer` = whoever executed it); nothing is sent.
   Make no other plan for this index between steps 1 and 4: the day-7
   planner carries the announcement from the latest plan only.
5. Seven days after the timelock's execution: day 7 as usual.

The lag from the reconstitution to the execution is the timelock's delay
plus seven days. The decision draft says so with
`gen-recon-decision.mjs --owner-delay-hours <hours>`.

### Reads after a write, and re-runs (2026-10-01)

The public endpoint (`https://sepolia-rpc.giwa.io`) is load-balanced: the
node that returned a receipt is not always the node that answers the next
request. On 2026-10-01 an `eth_getCode` right after a deployment receipt came
back empty and stopped the mock deployment. A node that has not seen the
receipt's block answers with an error ("header not found"), an empty answer
("0x", a null block), or — at `latest` — the state from BEFORE the
transaction. `keeper/basket-recon.mjs` and `keeper/set-bidder.mjs` follow two
rules (`keeper/readback.mjs`):

- **A read after a write names its block.** Either the receipt's own block
  (the checks that a write did what it should: the pending tuple and eta after
  announce, the registry after execute and after each finalize, the reference
  after a first price, `isBidder` after setBidder), or the newest block the
  RPC reports raised to the highest receipt block the run has seen (every
  read that decides the next step: balances and references before and after
  fills, the curve factor, the vault after a round, chain time — and every
  simulation, so a lagging node cannot fake a revert). A node without that
  block errors or answers empty; it cannot answer stale. Such a read is
  repeated for up to 30 s, then the run stops with a message naming the
  block (in `basket-recon`, a request inside it that the node turns away has
  30 s of its own: next section). Until the run's first receipt — when the
  plan's `sent` list records none either — reads are at `latest` as before (a
  dry run of a fresh plan never leaves that path).
- **What was sent is on disk before anything else is read.** `basket-recon`
  appends each transaction hash, with the gas limit it is sent with, to the
  plan's `sent` list and saves the plan the moment the RPC returns the hash
  (before waiting for the receipt), then completes the entry (block, status)
  from the receipt. After a successful receipt nothing throws until the
  stage has saved its record: the block's time is read at the receipt's
  block within the bound and is `null` if it cannot be (announce then takes
  `at` = eta − 7 days, exact by construction); the stage records announce /
  execute / first price / fill / finalize from the receipt and its events,
  saves, and only then reads to check. A failed check stops the run with the
  record already in the plan file, which the workflow commits after a failed
  stage too. The auction id is the one in the open's `AuctionOpened` event,
  not `auctionCount` read before the open. `set-bidder` prints the hash when
  sent and writes its `bidder-log.jsonl` line (with `null` for a read that
  never answered) before it stops.

**A re-run after a stop right after a mined transaction.** Every run first
settles the plan's `sent` entries that have no receipt: mined → completed, and
its block raises the run's read floor; no receipt → **REFUSED** with the hash
("look the hash up on chain …; if it was dropped, set `"status": "dropped"` on
that entry and re-run") — nothing is done while an earlier transaction may
still land. A live run also **refuses while a signer has a transaction sent
but not mined** (pending nonce above the latest): a workflow run that was
*cancelled* does not commit its plan file, so its `sent` list is lost, and
this keeps the re-run from acting before that transaction lands; once it is
mined the chain-side records below pick it up. Then, per stage:

| Stopped right after | A re-run |
| --- | --- |
| announce mined, not in `plan.announce` | the pending change hashes to the plan's tuple → **adopted** into `plan.announce` (`adopted: true`; tx from `sent` or the `RegistryChangeAnnounced` log since the plan's block), nothing sent, exit 0 — the day-7 planner then carries it. Another change pending → REFUSED as before. This change pending and recorded → REFUSED "already pending and recorded" (nothing to send). |
| execute mined, not in `plan.execute` | nothing pending and the registry holds the change → recorded from `sent` or the `RegistryChangeExecuted` log (signer = keeper, `byThirdParty: false`), as for a third party's execute; first-prices follows. Recorded but without `assetCount` (the check never answered) → "already executed", continues. |
| first price mined, not in `plan.firstPrices` | the chain reference equals the plan's first price → **recorded** (`adopted: true`, tx from `sent` or `RefPricePosted`), not posted again. |
| openAuction mined, not filled | the auctions stage, once it is past its first checks, **cancels** every auction opened since the plan's block that is still open before it opens anything (a dry run prints it). |
| same-value re-post mined | nothing to record; the trade is re-read and re-posted from the chain. |
| fill mined, not in `plan.fills` | **recorded, never traded again**: matched to the planned round-1 trade with the same sell/buy pair (the planner never repeats a pair), so round 1 skips it; two planned trades with that pair → REFUSED (record it in `plan.fills` by hand); no planned pair → recorded as `adopted-<auction id>` (residual rounds and re-drains are computed from live balances). Under `fair`/`open` an adopted fill of our bidder with a loss at the current references (`lossAtRef` ≠ 0; on a day-band vault `lossAtCurrentRef` ≠ 0 — see HALT below), or a planned one outside the fair window under `fair`, → HALT after it is recorded, as a fill made now would; a fill by another bidder is recorded `external: true` and held to the contract's curve only (next section). A drain whose finalize did not run is finalized by the sweep after round 1. |
| cancelAuction mined | nothing to record (the trade reopens from live balances; an orphan is closed). |
| finalizeRemoval mined, not in `plan.finalize` | **recorded** from `RemovalFinalized` by the auctions, finalize or verify stage, so verify's asset count matches. |
| setBidder mined, not logged | the chain already says `allowed` → nothing sent. setBidder emits no event, so the line cannot be rebuilt: take the hash from the run's log (printed when sent) and add the line by hand. |
| any stage, and the day's mark has moved a reference since the plan | the plan sized its auctions at the references it read (`chainRefAtPlan`). The auctions stage, once it is past its first checks, records the earlier run's fills and finalizes and cancels what it left open (rows above), then **REFUSED** "reference(s) moved since the plan sized its auctions"; `day7` refuses before it sends execute. Make a new plan after the mark and dispatch again — after execute, with `reweight_block` (the new plan sees no add; "Someone else executed" for the work-order file). The new plan reads the balances the earlier run left, so nothing is traded twice. |
| the job stopped by GitHub's 6-hour job limit (one auction takes about 20 minutes on the public chain: a 22-auction qX20 session is about 7.3 hours) | the runner is terminated, so the plan file is **not** committed: main holds the plan stage's version, with none of the stopped job's records. **Dispatch the same stage again with that plan before making any new plan.** The same UTC day: `day7` (or `auctions`), once it is past its first checks, records every fill and finalize of the stopped job from the chain, cancels the auction it left open, and trades only what is left — or, if the mark moved a reference meanwhile, records all that and then refuses (row above); its commit keeps the records. A later UTC day: `auctions` and `day7` refuse the old plan before they read anything, so dispatch `verify` first — it records the stopped job's fills and finalizes into the old plan and is committed even when its weight checks fail — then the new plan with `reweight_block`. A new plan made first overwrites the same day's plan file and reads only from its own block, so the stopped job's fills would be in no plan file. Rehearsed with `keeper/rehearse-day7.mjs --stop-resume` (second review of the planner change): the same-day re-run, the re-run refused after a moved reference and the resume with `reweight_block`, and the dry-run `verify` that records; a real 6-hour termination on GitHub is not. |

Known limits: a re-run that finds a fill matching two planned trades, a
`sent` entry with no receipt, or a HALT on an adopted fill stops and says
what to check — none of them proceeds in that run. A HALT on a fill comes
after the fill is recorded in `plan.fills` (in a live run, and in a `verify`
run even when it is a dry run; a dry run of another stage does not record
it), so a re-run does not judge that fill again and goes on: do the check
before re-running. One kind of recorded fill is judged again: on a day-band
vault, a fill that has its `fillTx` and whose `lossAtCurrentRef` is null or
absent. The finalize and verify stages, and the auctions stage only once it
is past its first checks, read the references at its block again, after they
have gone through the fills not yet in `plan.fills` (a run that stops before
that leaves the record as it is). When both are read and neither is 0,
`refSell`, `refBuy` and `lossAtCurrentRef` are filled in (a dry run of
auctions or finalize only prints them) and the fill is held to the HALT rule
below; otherwise the record stays as it is, a log line names the fill, and
the run goes on. On a day-band vault the keeper reads `refPrice` of both
legs at the end of the fill's block (an `eth_call` pinned at that block).
These are the references the fill used unless one changed later in that
block: a `RefPricePosted` of either leg after the fill (the daily mark signs
with the same key as the keeper's re-posts) can make `lossAtCurrentRef`
differ from the loss at the references the fill used, and `finalizeRemoval`
deletes the removed asset's reference (it then reads 0 and
`lossAtCurrentRef` is recorded null, unknown). Check such a fill, and any
fill recorded with `lossAtCurrentRef` null, by hand: for each leg, look in
the fill's block for a `RefPricePosted` of that leg — the last one before
the fill is the price the fill used; if none comes before the fill, read
`refPrice` at the block before. The fill lost nothing at the current
references when `buyPaid × refPrice(buy)` is not below
`sellTaken × refPrice(sell)`. A transaction nonce read from a lagging node
can be stale; a send it refuses as "nonce too low" is retried by
`sendNonceSafe`, and one it accepts but never mines ends as a `sent` entry
without a receipt (REFUSED on the next run until it is looked up).

**Rehearsal.** `node keeper/test/rehearse-readback.mjs --date <today> --index
qdefi --main-recon <an earlier basket-recon.mjs> --stop-variant` forks GIWA
Sepolia and runs announce → 7 days → re-plan → mark → day7 (the keeper bids)
through `keeper/test/lag-proxy.mjs`, once with no lag and once lagging (after
every receipt the next reads of each read method come from a node one block
behind: stale, empty, not found, in turn), with block times fixed, and
requires the same plan records, the same mined transactions and the same
vault state. `--main-recon` adds an earlier version of the tool. One from
before the read-back of 2026-10-01 lost the announcement through the same
lagging proxy (next to today's `basket-plan.mjs` it cannot announce). The one
from before the `GAS` table of 2026-12-22 sends, with no lag, the same
transactions as this tool but for the gas limits of `setRefPrice` and `fill`.
`--stop-variant` adds a node that goes dark for 40 s right after the fill's
receipt (the run stops, fill recorded) and a re-run on the clean node, which
must finish with the same transactions and vault state as the clean run.
At present (2026-12-23) this script stops at an import too: its copy of the
tool lacks the same three modules as that of `keeper/rehearse-day7.mjs`.
Unit tests: `node --test keeper/test/*.test.mjs`
(`readback-helpers`, `recon-readback`, `set-bidder-readback`; other bidders: `recon-external-fills`).

### When the node turns requests away (2026-12-23)

The public endpoint counts requests in windows of 10 seconds (measured on
2026-11-18). Past the count it answers HTTP 429 with the JSON-RPC error -32016
"over rate limit" until the next window opens; a refused request does not make
that time longer. viem does not ask again after this code, so until this
change one such answer to a fill's simulation cancelled a good auction and
stopped the stage. Every request of `keeper/basket-recon.mjs` now goes through
`keeper/patient-http.mjs`:

- **A read, a simulation or an estimate** that the node turns away for a
  reason of its own (a rate limit, a backend offline or over capacity, a
  timeout, HTTP 408, 429 or 5xx, an internal error without data, no answer)
  is asked again every second, each for up to 30 s (looked at between two
  tries, so a request that hangs can make it longer). The log then has one
  line: "(the node turned eth_call away 4 time(s) — over rate limit; answered
  after 4.1 s)". An answer about the request itself — a revert, out of gas, a
  method or a block the node does not have — is not asked again there: it is
  handled as before.
- **A signed transaction** is offered again only after a rate limit: -32016
  or -32017, which the gateway in front of the node answers before it passes a
  request on, or an HTTP 429 without a JSON-RPC error, which comes from in
  front of the gateway. The transaction was not sent then. What is offered
  again is the same signed transaction, with the same nonce and the same hash:
  it can be mined only once. "Already known" means that the node has this very
  transaction, and the run goes on with its hash. After an error for the nonce
  ("nonce too low", "replacement transaction underpriced") the tool looks that
  hash up, and goes on with it when the node knows it. The tool signs the call
  again under the next nonce (`sendNonceSafe`) when the node does not know the
  hash, or when it is the hash of an earlier call of the plan: two equal calls
  (`faucet()`) can be the same bytes when the nonce of the second is read from
  a node that is behind. After any other failure of a send the node may have
  the transaction, and the run stops as before (a re-run finds it: the section
  above).
- **Still turned away after 30 s.** The stage stops with "… is not sent — the
  node turned eth_call away 31 time(s) over 30 s (over rate limit)": that call
  was not sent. Run the stage again. When the call is a fill, the stage
  cancels its auction before it stops. When the cancel is turned away too, the
  message says that the auction could not be cancelled: run the stage again
  soon (it cancels the auction first), or cancel it by hand. When the call is
  a re-post that follows the `openAuction`, the auction stays open, as after
  any refused re-post (**Gas limits** above). A receipt that does not come
  after three waits, and a read outside a call, stop with the messages they
  had. `verify` fails with "redeem simulation not answered": run it again.
- **A fill has less time.** The fair window of an 1,800 s auction ends 1,205 s
  after the open. The tool aims at 1,166 s, and its fills of October 2026 were
  mined 1,182 to 1,198 s after the open (73 fills), so 7 to 23 s were left.
  From 5 s before the end of the window on, the tool repeats no request of the
  fill's own call that was turned away, and from then on a run that had to
  repeat a request since the auction opened does not pass the fill to the
  node: the stage cancels the auction and stops ("… no time is left in the
  auction's window"). Run the stage again. When the wait came earlier, in the
  re-posts or the reads between the aim and the fill, the auction is cancelled
  and opened again, as for any missed window (three auctions at most). A run
  that repeated no request since the auction opened is not held to that
  moment. In such a run three waits are as before the change: for a block that
  a node has not got yet, for the next nonce, and inside one request that viem
  itself asks again (no answer for 10 s; an HTTP error without a JSON-RPC
  error, after the time in its `Retry-After` header when it has one).
- **Many refusals in one session.** Other traffic can share the count
  (measured on 2026-11-18). Do not run another program that reads the endpoint
  from the same machine during a session. A new workflow run starts on another
  runner.

The other tools (the planner, the daily mark, `set-bidder`) still use viem's
own transport. Unit tests: `patient-http`, `recon-rate-limit` (whole trades
with a signer against a local node that turns requests away). Rehearsed on
2026-12-23 on a fork behind a proxy that gives the endpoint's answer past 30
requests in 10 seconds, and for 3 to 10 seconds at each step of a trade: a
session of 37 trades ended with exit 0 and every fill inside the fair window;
687 of its 5,239 requests were turned away.

### Other bidders on the vault (2026-10-13)

Once bidding is open (`biddingOpen`, or another address whitelisted), anyone
may fill our auctions. `basket-recon.mjs` treats such fills as trades of the
vault, not as errors:

- **References at the open.** For an auction that waits for its fair point,
  both legs are re-posted at their chain values right before `openAuction`,
  and again right before our fill. The auction is fillable from its first
  block until `maxRefAge` (the vault's value, recorded in the plan as
  `vaultState.maxRefAge`; 3,600 s when this was written, so a 1,800 s
  auction fits). A reference that moved since the trade read it stops the
  run before the open (same guard as the pre-fill re-post).
  `--fill open`/`natural` and remnants fill at once: their one pair of
  re-posts right after the open is unchanged.
- **Before our fill** the auction's `sellRemaining` and the vault's balance
  are read at one block. Our fill takes the smaller. Fills by others found
  there are recorded in `plan.fills` first, under the trade's seq, with
  `bidder`, `external: true`, `adopted: true`, `policy: "external"` and
  `logIndex`. An auction others took entirely is done (no re-post, no fill);
  a drain then finalizes at once. Our own fills now carry `external: false`.
- **A race.** Another fill can land between our read and our fill: a
  simulation refused `CapExceeded`/`AuctionClosed`, or a mined revert while
  `sellRemaining` fell. The run reads the auction again (a refusal at the
  block the simulation ran at, a revert at a block ≥ its receipt's), records
  their fill and fills what is left (at most 3 times in a row, then it
  cancels the auction, records their fills and stops; if the cancel fails,
  the message says so; on a re-run round 1 counts that trade as done, and the
  residual rounds trade what the bound still needs). The reverted fill stays
  in `sent` as `reverted`.
- **After a cancel.** A fill can also land between our read and our cancel
  (a missed fair window, nothing left to sell, the unfilled rest after a
  partial fill of ours, an auction a re-run finds left open). A live run of
  the auctions stage also cancels our auction, if it is still open, before
  these stops: a fourth lost race in a row; a HALT on a fill it has just
  made that took less than the auction had left; a HALT on a fill it finds
  in the auction (see HALT below); and a fill of ours that lost no race and
  either failed in the simulation (the vault refuses it, its gas limit is
  too low, or it failed with the limit and the cause is not known — **Gas
  limits**), was not sent because the node turned it away or because a wait
  for the node used up its time, or was mined as a revert. (Other stops come
  without a cancel, among them: a send that fails after it was passed to the
  node, or that brings no receipt, a simulation that no node ran at all within
  the read bound, a reference found moved before the re-posts that follow the
  `openAuction`, one of those re-posts refused or mined as a revert, and a
  failed read of the auction after a fill that may have lost a race.) After
  every cancel the auction is read again at a block ≥
  the cancel's and fills by others are recorded; a live re-run of the auctions
  stage with the same plan, once it is past the stage's first checks, cancels
  what was left open before it records any fill or stops on a HALT (the
  finalize and verify stages cancel no auction). A missed window reopens only
  what the auction had left; nothing left → the trade is done (a drain then
  finalizes).
- **HALT.** Our bidder keeps the fill policy (fair window, no loss at the
  current references). On a vault without a day band that loss is the
  event's `lossAtRef`. On a day-band vault `lossAtRef` is measured at
  yesterday's start prices (the loss anchors) and is what the daily budget is
  charged (scaled per share when the supply changed since the
  day's first fill): a fill at fair books `lossAtRef` > 0 when the
  sell leg's reference fell against the buy leg's since the
  anchors. There the keeper recomputes the loss from
  the event's `sellTaken` and `buyPaid` at the references at the end of the
  fill's block (`refSell`, `refBuy`, `lossAtCurrentRef` in `plan.fills`),
  stops only when that is not 0 (or could not be read, or a reference reads
  0 there), and logs `lossAtRef` with the daily budget left for a fill made
  in that run (a fill adopted from the chain is recorded with its
  `lossAtRef`, without the budget line). A reference of
  either leg posted later in the same block (the daily mark signs with the
  keeper key) can make `lossAtCurrentRef` differ from the loss at the references
  the fill used, so a HALT can come on a fill that was fair: check it by
  hand as in "Known limits" above before re-running. The contract
  refuses a fill past the budget (`DailyBudgetExceeded`). Another bidder's
  fill passes anywhere on the contract's curve, 10,000 − `maxFillLossBps` to
  10,000 + 200 bp, including a fill below fair (priced no lower than the
  floor at the current references; its `lossAtRef` is charged to the daily
  budget). A factor off the curve, a fill after the auction's duration, or a
  loss at the current references at or above fair (unless a reference moved
  later in the fill's block, as above) is a fill the contract could not have
  taken: HALT after it is recorded. If our auction is still
  open, a live run of the auctions stage cancels it before it stops, so that
  no one fills it while the run is stopped; if that cancel fails, the HALT
  says so — cancel the auction by hand (a live re-run of the auctions stage
  with the same plan also cancels it as left open, once it is past the
  stage's first checks).
- **Ours or theirs.** Ours: this run's bidder and keeper, the vault's owner
  and keeper, every fill sender in the plan's `sent` list and every bidder of
  our own fills. Any other address is external.

## Sleeve indexes — Barbell and Triens (added 2026-09-22, running since then)

Two more paper indexes exist in this repository and **both have run in the
daily job since 2026-09-22**. Their steps in `.github/workflows/paper-index.yml`
are enabled, their rulebooks (`keeper/rulebooks/{barbell,triens}.json`) carry
`inception.date` 2026-09-22, and their lines are in
`trackrecord/record-{barbell,triens}.jsonl`. A paper series may not start
before an owner decision anchors its inception date; theirs are
`2026-09-22-barbell-paper-inception` and `2026-09-22-triens-paper-inception`.

**Dry runs:**

```bash
node keeper/paper-index.mjs --index barbell --dry-run
node keeper/paper-index.mjs --index triens  --dry-run
```

A dry run writes `keeper/dryrun/{state,record}-{index}.*` and touches nothing
else. It does not de-duplicate by date, so running it twice in one day
exercises the reconstitution branch and then the mark-to-market branch.

**How a paper index is turned on, when the owner has decided (five steps, in
order; written before the 2026-09-22 inceptions and kept as written, apart
from step 4):**

1. Write the inception decision document and anchor it (`anchor-decision`
   workflow), as for qREV on 2026-09-16.
2. Fill `inception.date` and `inception.decision` in that index's rulebook and
   update its `status` string.
3. Delete the `if: false` line from that index's step in
   `.github/workflows/paper-index.yml`, and add its files to the "Commit
   records" step's `git add` list (`trackrecord/record-{index}.jsonl`,
   `trackrecord/anchors-{index}.jsonl`, `keeper/state-{index}.json`).
4. Add the series to `scripts/verify.mjs`'s series table (one line beside the
   `qrev`/`qdefi` entries: records, anchors, `anchorPrefix: 'qxpi-<index>:'`,
   `checkDecisions: false`). Barbell, Triens and qAI have their entries
   there.
5. Run it once by hand with `--dry-run`, read the output, then let the schedule
   take it. Do **not** run the non-dry path twice in one day: the record is
   append-only and a day that already has a line is skipped, but the habit is
   what protects it.

Keep both steps in the same job. Every step there signs with the same
`KEEPER_PK`, and the `keeper-key` concurrency group is what stopped the nonce
race that killed the 2026-09-18 run. A separate workflow would sit outside the
group.

## qAI — AI sector index (added 2026-09-22, running since then)

`keeper/rulebooks/qai.json` carries `inception.date` 2026-09-22
(`2026-09-22-qai-paper-inception`), the qAI step in
`.github/workflows/paper-index.yml` is enabled, its files are in that
workflow's "Commit records" `git add` list, and its lines are in
`trackrecord/record-qai.jsonl`.

**Dry runs:**

```bash
node keeper/paper-index.mjs --index qai --dry-run   # 1st run: reconstitution
node keeper/paper-index.mjs --index qai --dry-run   # 2nd run: mark-to-market
```

**Turning it on** (written before the 2026-09-22 inception; kept as written,
apart from one later note) follows the same five steps as the sleeve indexes
above, with three additions specific to this leg:

- Step 3 also means *uncommenting* the three qAI paths already written into
  the "Commit records" step (`trackrecord/record-qai.jsonl`,
  `trackrecord/anchors-qai.jsonl`, `keeper/state-qai.json`), not just deleting
  the `if: false`.
- Before step 1, close the open items the keeper is currently resolving by
  reading the rulebook one way rather than the other — they are listed in
  `docs/paper-index.md` under "qAI … open, found by running it". The bucket-table
  coverage question (§8/D6) is the one that can change membership. D5 (listing
  date) was closed on 2026-09-22 in favour of CoinMarketCap's `dateAdded`.
  (Changed at the 2026-10-01 reconstitution: the age is counted from the
  earlier of `dateAdded` and the CoinGecko proxy — decision
  `2026-09-29-source-reconciliation`.)
- The classification sources have **no fallback**. Watch the first scheduled
  run's `sources:` line; a run that cannot reach either source writes no
  record for that day, and a missing day is never backfilled.

### What can go wrong in qAI specifically

| Symptom | What it means | What to do |
| --- | --- | --- |
| `CoinMarketCap listing returned no rows` | the tag source answered but with nothing usable — membership cannot be decided | nothing on the day: the run fails and writes no record. If it repeats across a reconstitution the membership is frozen at the last one (qai.md §8); two quarters of that is a §12 question for the owner, not an operator fix. |
| `HTTP 4xx/5xx for https://api.coinmarketcap.com/...` | same, from the other side | as above. There is no API key to rotate — the endpoint is public and unauthenticated. |
| `§12-1 WATCH: only N eligible name(s)` | fewer than 5 names cleared both sources and all three gates | nothing operational — the level is recorded as-is and the empty seats sit in cash. It is a signal for the owner: on that quarter the rule says the product would not be launched. |
| `seats 7/10 filled … cash 0.00%` | normal for a thin category | expected. Empty seats do **not** by themselves create cash — the weights renormalise across the names that are there. Cash appears only when the caps leave weight with nowhere to go, or when nothing at all is eligible (then 100%). |
| `cmcMcap=…=disagrees` on a member | the two sources' market caps differ by 2× or more | nothing operational. The gate is on CoinGecko, the house source; both numbers are in the record so the disagreement is auditable. It is an open rulebook item, not a rule the keeper applies. |
| `age=…d(ath-atl-proxy)` on a member | the proxy decided its age. Since the 2026-10-01 reconstitution this means that the proxy's date is earlier than CoinMarketCap's `dateAdded`, or that CoinMarketCap has no `dateAdded` for that name (decision `2026-09-29-source-reconciliation`). Before that reconstitution it meant only that `dateAdded` was missing | check the name by hand before a reconstitution acts on it — where CoinMarketCap has no `dateAdded`, the proxy is wrong for anything whose all-time high or low is recent. |
| a member's market cap jumps between the ledger line and the basket line | the ledger prints the CoinGecko *category* row, the basket prints whichever row won the daily price map | both are CoinGecko; the two endpoints are snapshotted at different moments. Only the basket line feeds the record. |

### What can go wrong in these two specifically

| Symptom | What it means | What to do |
| --- | --- | --- |
| `FRED DTB3 unavailable and no usable copy in …` | no live read of FRED DTB3 worked, and neither `keeper/wc-snapshot/fred-dtb3.json` nor a file in `keeper/cache/` could be read as the series | check that `keeper/wc-snapshot/fred-dtb3.json` is on main and is valid JSON. The next run retries. This run wrote no record, and a missing day is never backfilled. |
| `FRED DTB3 not read (…) — using the saved copy …`, then `WAS written … This step fails on purpose` | no live read of FRED DTB3 worked; the reasons are in the message. The run used the saved copy it names, wrote the day's line, and exited 1 so that the alert opens. When the anchor step itself fails, only the first of the two messages is printed (on GitHub also as a warning annotation) and the run ends with the anchor error; the line is written then too | do not re-run to clear the alert: a same-day re-run finds the day's line, does not read FRED and normally exits 0, and if the other legs pass too the alert issue closes although FRED may still be failing. If the line was not anchored, the next anchoring run anchors it. If it repeats, find out why the read fails: once a day to accrue is more than 30 days after the copy's last print, the run stops with `no DTB3 print on or before …` and writes nothing. |
| `FRED DTB3 as just read ends at …, earlier than keeper/wc-snapshot/fred-dtb3.json (…)` | a live read gave a series whose last print is earlier than the committed copy's. The run used the series just read and left the copy as it was | nothing for this run. If it repeats, compare `keeper/wc-snapshot/fred-dtb3.json` with FRED's download of DTB3. |
| `no live price for N consecutive runs (limit 3)` | a held name has had no price for four runs | the run stopped on purpose and wrote nothing. Check the feed; if the name is genuinely gone, that is a rulebook §9 event and needs a person, not a re-run. |
| `quality seats: 4/10` on Triens | fewer names passed the screen than the rulebook's viability floor of 5 | nothing operational — the level is still recorded. It is a signal for the owner: the rule says a product would not be launched on that quarter. |
| `sleeve reset: … outside the 5-point tolerance` | the quarterly reset traded | expected on a reconstitution day after a large move. The line prints every sleeve's target, drifted weight and gap before it decides. |

## Leverage stage A — qBTC2X / qETH2X (qBTC2X from 2026-10-13, once its inception decision is anchored; qETH2X held)

qETH2X is held (owner, 2026-10-06): it does not open on 2026-10-13, its step in
`paper-index` is switched off (`if: false`), and no vault is deployed for it.
Its rulebook, JSON and draft decision stay in the repository; opening it later
is its own inception decision and a commit that switches the step back on.

`keeper/leverage-index.mjs` computes a synthetic daily-reset 2x level from
Binance spot 1-minute bars (aggregated to 15-minute bars), one line per closed
UTC day, and marks a testnet vault after the anchor. It runs as two steps of
the `paper-index` workflow (after qAI, before the qX20 mark), with the same
key, schedule and `keeper-key` group. Its rulebooks
(`keeper/rulebooks/qbtc2x.json`, `qeth2x.json`) hold the values the inception
decisions pin: check interval and trigger (120 minutes and 2.2 for qBTC2X, 30
minutes and 2.3 for qETH2X) and the level's cost convention (30 bp a trade,
4.5% a year on the debt). A changed JSON no longer matches its decision; the
leg then refuses (exit 2).

Until the inception decision `2026-10-13-<index>-paper-inception` is in
`trackrecord/decisions.jsonl`, and before 2026-10-13 00:00 UTC, every run says
`NOT IN FORCE` and exits 0, writing nothing. The first run after that writes
the genesis line (level 100). A line dated D holds the bars of UTC day D − 1;
it is written only after D 00:00 UTC on both the runner's clock and Binance's.
Once the series has a line, a mismatch with the decision is a refusal (exit 2):
a started series never stops silently.

**Order inside a run** (same as every paper leg): line → anchor → vault marks.
Each new line is first recomputed by `scripts/verify.mjs --recompute-only`, a
separate implementation that also checks the line's rule against the rulebook
JSON; if it disagrees nothing is appended (exit 1). There is no state file:
the last line's `book` is the state. A day the job missed is written by the
next run from the same bars and marked `late`.

**Dry runs** (keyless, labelled on every line they write):

```bash
node keeper/leverage-index.mjs --index qbtc2x --dry-run --replay 2020-03-10..2020-03-13 \
     --throwaway-check 120:2.2 --throwaway-level 30:4.5          # writes keeper/dryrun/
node scripts/verify.mjs --dir keeper/dryrun --series qbtc2x --recompute-only --allow-rehearsal
```

or the `leverage-dryrun` workflow (keyless, `contents: read`).

**Dispatching by hand** (the opening day and after): one keeper-key workflow at
a time. A run checks out main as it is when it starts, but a run created while
another is queued can still meet the other's push: dispatch the next anchor or
`paper-index` run only after the previous run's commit is on main, never while
a scheduled `paper-index` run is waiting, and never with "Re-run jobs".

**Lines on main before anything goes on chain** (the keeper-clock layout, G2,
if it is merged): run the leg once without `--anchor` and without the key —
it writes the lines only — push them, then run it again with
`--anchor --no-new-lines` and the key: it anchors every line that has no
anchor entry, in order, then marks; it computes no line and calls no
exchange, so a day that ends between the two runs is not written and
anchored unpushed. (`scripts/anchor-pending.mjs` anchors only a series' LAST
line; a leverage run that caught up several days needs this path instead.)

**The vault** (`keeper/deploy-mark-vault.mjs`, workflow `mark-vault-setup`,
dry run unless `live` + `EXECUTE`): a QuadrixIndexVault deployed with deposit
cap 0, then its guardian appointed (`setGuardian`, a second transaction). The
artifact is first compared with the code of the qBTC2X vault named in
`keeper/leverage-vaults.json` (which must answer `symbol()` qBTC2X and a
guardian other than 0), and the guardian must not be 0, the keeper or the
owner. Its address goes to `keeper/leverage-vaults.json` only after both
transactions are read back; the leg marks it when that entry has an address
and a `gate`. qBTC2X's gate is `{"mode":"step"}` (owner, 2026-10-05):
contract-bounded steps, never stopping on size. The leg marks only a vault
whose `symbol()` is the index's ticker. There is no unpause action in
`mark-vault-setup`: a pause stays until a workflow change. The registry line
is checked before every owner action (set-guardian, open-deposits, pause):
the address must run the artifact's code, answer the index's ticker and have
the signer as its keeper, or nothing is sent.
From 2026-12-08 the artifact is the code of the vaults deployed that day,
whose constructor takes the guardian: the tool refuses a deployment with it
(the deployment path above was written for the constructor without it) and
runs the owner actions as before. Its tests run the deployment path on the
artifact before that day, kept as a test fixture.
Every transaction is signed first and its hash and nonce are written to
`keeper/mark-vaults.jsonl` as a `signed` line before it is broadcast.
On a re-run, a `signed` line with no receipt line is looked up on the chain
first: if it is mined, its receipt is recorded and the run goes on (a mined
deployment continues to its read-back, setGuardian and the registry);
if not, the run is refused until a person checks that hash and nonce on the
explorer — it never sends again on its own.

**Freshness** (`scripts/watchdog-series.mjs`, check 5 of the six-hourly
watchdog): it reads only the outputs, so it also catches a job that never ran.

### What can go wrong in the leverage leg

| Symptom | What it means | What to do |
| --- | --- | --- |
| `REFUSED: check.minutes …` / `check.trigger` / `level.primary`, exit 2 | a tested value or the cost convention is empty or outside the grid | nothing to re-run. The values come from the sixth test's result file and an owner decision; the rulebook is pinned by the inception decision, so a change is a new decision. |
| `NOT IN FORCE: …`, exit 0 | the inception decision the rulebook names is not in the ledger yet, or it is before the inception date — and the series has no line yet | expected until the inception decision is anchored. |
| `REFUSED: the inception decision … is anchored, but …`, exit 2 (before the genesis line) | the decision is anchored (irreversible) but the files do not satisfy it: the rulebook JSON no longer hashes to the sha256 the decision contains, the ledger entry has another date, or the document is missing | nothing was read or written; the genesis line is due and will not be written. Restore `keeper/rulebooks/<index>.json` to the exact bytes the decision pins (git history), or, if the pinned bytes are wrong, anchor a postponement decision — never edit the anchored decision. The day(s) missed are written by the next run from the same bars, marked `late`. |
| `REFUSED: … already holds N line(s), so the series has started — NOT IN FORCE: …`, exit 2 | the series has lines, but the rulebook JSON no longer hashes to the value its inception decision pins (or the ledger entry changed) | nothing was read or written. Revert the edit to `keeper/rulebooks/<index>.json`: a pinned value changes only by a new decision. The days missed meanwhile are written by the next run from the same bars, marked `late`. |
| `… not final (no closed 1-minute bar at or after …)` | the UTC day has not ended on Binance yet | nothing. The next run writes it. A day is never written early. |
| `line D not written: the runner's clock … is before DT00:00Z` | the runner's clock says the day has not begun (a source answering from the future is not followed) | nothing. |
| `Binance says <day> has not ended …, but the runner's clock is … more than a day later — the source is stuck`, exit 1 | Binance's clock or bars are stuck a day behind | nothing written. Check https://data-api.binance.vision/api/v3/time by hand; the next run continues, and the missed day is written `late`. |
| `Binance (data-api.binance.vision) failed while … <day>: fetch failed` / `HTTP 503` / `no complete answer within 60 s`, exit 1 | Binance unreachable, failing, or answering too slowly (each request is cut at 60 s, four tries) | nothing written for that day or later. The next run continues from the last line and writes the missed day `late`. No other exchange stands in. |
| `--anchor requested but KEEPER_PK is not set — lines are written unanchored`, exit 0 | the step ran without the key secret | the lines are written and committed without anchors; no failure issue opens. The watchdog reports `has no anchor txHash` within six hours. Restore the secret; the next run with the key anchors the unanchored lines first, in order. |
| `Binance BTCUSDT <day>: 1439 of 1,440 1-minute bars … halted` | a gap in Binance's bars, or a short answer — the two cannot be told apart | nothing on the day; the series waits (no later day is written either). If a second fetch still shows the gap and Binance announced maintenance, add `{id, index, day, sha256, missing, note, confirmedAt}` to `keeper/leverage-gaps.json` with the sha256 the halt line printed and an `id` of its own (e.g. `qbtc2x-2026-10-12`) — a commit to the public repository, so an owner confirmation. The keeper then computes that day from the bars that exist and records `gaps` and `gapAccepted`. Never fill bars. |
| `keeper/leverage-gaps.json: the accepted gap of … has no "id"`, exit 1 | the entry above was added without `id` | add the `id`; nothing was written. |
| `two fetches of the same day differ` | Binance answered differently twice in a row | nothing; the next run fetches again. |
| `independent recompute … rejected line …` | the keeper and `verify.mjs` disagree on a line | read the FAIL lines it prints. If they name the rulebook JSON or the gap entry, fix that file (it does not match the decision). Otherwise stop the step (comment it out, commit) and report: one of the two implementations is wrong, and nothing was appended. |
| `vault marks FAILED after line #N was written and anchored` | a `setNav` reverted or the read-back disagreed | the line and the anchor are on disk and committed. The next run continues from the vault's `navPerShare`. If it repeats, check the vault's `keeper()` against the key. |
| `vault … is "qETH2X", not qBTC2X — keeper/leverage-vaults.json names the wrong vault` | the registry entry points at another vault | nothing was marked. Correct the address in `keeper/leverage-vaults.json` from `keeper/mark-vaults.jsonl` (a public commit). |
| `vault … cannot reach navPerShare … the contract's 25% bound rounds to zero` | the vault sits at navPerShare 3 or below and the line is not a model liquidation | nothing was sent; the vault cannot be moved by any key. It needs a new vault, which is its own decision. |
| watchdog: `<index>: no record-<index>.jsonl …h after its inception` | the opening day passed 16 h ago with no genesis line | read the last `paper-index` run's two leverage steps: `NOT IN FORCE` means the decision is not in `decisions.jsonl` on main (check the anchor run's commit); a refusal means the JSON or ledger does not match the decision. |
| watchdog: `<index>: stale — latest line is D …` | no new line 40 h after D 00:00 UTC (a series ended by a model liquidation is not reported) | read the last `paper-index` run; if it did not run, dispatch it once (see "Dispatching by hand"). The missed days are written `late`. |
| watchdog: `<index>: line seq N (D) has no anchor txHash` | a line was written without the key, or the anchor failed after it | the next run with the key anchors it first. If it persists, check the `KEEPER_PK` secret and the keeper's gas. |
| `REFUSED: <what> of <index> on chain 91342 was signed (tx …), the log has no outcome for it, and the chain has no receipt for it; nonce N of 0x… is …` from `mark-vault-setup` / `deploy-mark-vault.mjs`, exit 2 | an earlier run signed this transaction and wrote its hash and nonce, then stopped before it saw a receipt; the node that answered now has no receipt for it | do not deploy again and do not mark it abandoned yet. Look the hash and the nonce up on the explorer. **Mined:** re-run the same command — the receipt is recorded and the run goes on (a deployment goes on to its read-back, setGuardian and the registry). **Pending:** wait, then re-run. **The nonce is used by another transaction:** append `{"index","chainId","tx","status":"abandoned","note"}` to `keeper/mark-vaults.jsonl`. **The nonce is not used and the run that signed it printed a node rejection (for example insufficient funds):** the transaction never entered a pool; append the same abandoned line, then re-run. **The nonce is not used and that run lost the node's answer:** do not mark it abandoned; wait until the nonce is used, then follow the rows above. An abandoned line is a commit to the public repository. |
| `REFUSED: a deployment of qbtc2x on chain 91342 was already sent (tx …)` from `mark-vault-setup` / `deploy-mark-vault.mjs` | an earlier deploy was sent (it is in `keeper/mark-vaults.jsonl`) but its address never reached `keeper/leverage-vaults.json` — the read-back disagreed, or setGuardian did not complete | do not deploy again. Look the transaction up on the explorer: if it created the vault, write that address (and `deployTx`, `block`) into the registry after the same read-back checks by hand; if it failed or is to be dropped, append `{"index","chainId","tx","status":"abandoned","note"}` to `keeper/mark-vaults.jsonl` (a commit to the public repository). |
| `deployed at 0x… (tx …, logged) but setGuardian did not complete` from `mark-vault-setup` / `deploy-mark-vault.mjs` | the vault exists with guardian 0; the registry was not written, so the leg does not mark it | do not deploy again. Check the vault by hand (owner, keeper, cap 0), write its address (and `deployTx`, `block`) into `keeper/leverage-vaults.json` (a commit to the public repository), then run `mark-vault-setup` with task `set-guardian` and the same guardian. |
| `REFUSED: … the reference vault …` (no code, another symbol, guardian 0, or the code differs) | the registry's qBTC2X line does not name a vault running the artifact's code | nothing was sent. Check the qBTC2X address in `keeper/leverage-vaults.json` against the redeployment record; on a fork, take the fork at a block after the redeployment. |
| `MARK HALTED: … beyond the ±15% gate` | only with `gate: {"mode":"halt"}` | a person compares the line's level with Binance and decides; the halt gate has no override flag — changing the gate is the owner's decision. |
| `<ticker> <day>: MODEL LIQUIDATION NOT WRITTEN — the bar HH:MM UTC has a low of … at which debt ÷ collateral is …`, exit 1 | the day's bars would end the series (LTV at a bar low ≥ the LLTV placeholder). A model-liquidation line waits for a person (owner, 2026-10-06) | nothing was written for that day or later, nothing anchored, the vault not marked (it keeps its last price; deposits and redemptions still settle at it). The failure issue opens and every later run halts the same way. Compare the low of the 1-minute bar the message names with other venues' 1-minute bars for the same minutes and with Binance's web chart. **If the low is real:** add `{id, index, day, sha256, liquidation: {bar, ltvLow}, note, confirmedAt}` to `keeper/leverage-gaps.json` with the values the message printed and an `id` of its own (e.g. `qbtc2x-2026-10-12-liquidation`) — a commit to the public repository, so an owner confirmation. The next run writes the level-0 line naming that id (`liquidationAccepted`), anchors it, steps the vault to its floor and pauses deposits. **If the low is not real:** add nothing. The series stays halted: the code to continue from a corrected book is not written, and continuing needs an anchored correction decision. |
| `keeper/leverage-gaps.json: the accepted model liquidation of … has no "id"`, exit 1 | the entry above was added without `id` | add the `id`; nothing was written. |
| a line with `liquidated` | the model's total loss, accepted by a person (`liquidationAccepted` names the entry) | the series has ended: the vault is stepped to its floor (3 units) and, if the keeper is its owner, paused, in the run that wrote the line. Nothing is written after it. No key can raise the vault from its floor. A new series is a new decision. |
| `REVISED qbtc2x <date>` from `verify.mjs --refetch-bars` | Binance now serves different bars for a recorded day | the line's bars are the record; nothing is rewritten. Note it here; a correction notice is a decision. |

## qVOL — the BTC realized volatility line (not in force until its inception decision is anchored)

`keeper/vol-index.mjs --line realized` writes one line per closed UTC day: the
annualised volatility of bitcoin over the 30 UTC days before the line's date,
from the closes of Binance spot BTCUSDT 1-minute bars (definition:
`docs/vol-index.md`). It is a measurement: nothing is held, there is no fee and
no starting level. Its rulebook JSON is `keeper/rulebooks/qvol.json`.

**Daily leg.** A step of the `paper-index` workflow after qETH1.5X, with the
same `KEEPER_PK`, schedule (00:25 UTC) and `keeper-key` group. The step runs
on node v22.23.1, the runtime of the registered reproducibility test (it sets
that version up just before the step, checks `node --version`, and sets node 20
up again for the steps after it). While `inception` is null in the rulebook
JSON every run prints `NOT IN FORCE` and exits 0, reading and writing nothing.
The inception decision `<E>-qvol-inception` is effective on the day it is
anchored, E; the first line is dated E + 1 (`inception.date`) and written by
the 00:25 UTC run of that day. The leg checks that the decision is in
`trackrecord/decisions.jsonl`, still hashes to the ledger's value, contains the
rulebook JSON's sha256 and is effective the day before `inception.date`.

**Order inside a run.** The decision (id `<YYYY-MM-DD>-qvol-inception`, in the
ledger on the date in its id) → `scripts/verify-vol.mjs` recomputes the whole
record (and no line after the runner's clock, no dry-run line) → with the key:
the decision's own anchor transaction (the signer's self-send of `qxdec:` + its
sha256) and the last line anchor again (on chain, the signer's, this line's
hash; one dropped by a reorg is sent again) → anchor any line an earlier run
left unanchored, each after a fetch of the bars it records (the whole record was recomputed first) →
before the first new line, the last line's day once more (the same bars as the
line records) → for each closed day: fetch the day's 1-minute bars twice and
compare them → build the line → Binance's daily candle of the day must close
where the 1-minute bars do → `scripts/verify-vol.mjs` recomputes the line (a
second implementation) → append to `trackrecord/record-qvol.jsonl` → anchor
(zero-value self-send, calldata `qxpi-qvol:` + the line's hash,
`trackrecord/anchors-qvol.jsonl`; each receipt waited for at most 5 minutes) →
after the last anchor, check that the registry's `deployTx` is the keeper's own
creation of the vault, then mark the display vault (`keeper/marks-qvol.jsonl`).
A line D is written only after D 00:00 UTC on the runner's clock and Binance's.
A day the job missed is written by the next run from the same closed bars and
marked `late`. No day before the first line is ever written. Two halts can be
passed once a person confirms what they found, in
`keeper/vol-index-source-checks.json` (absent until needed; a public commit, so
an owner confirmation): the halt prints the entry, the person adds `id`, `note`
and `confirmedAt`.

**Dry run** (keyless; lines carry `"shadow": true`):

```bash
node keeper/vol-index.mjs --line realized --dry-run --replay 2026-10-31..2026-11-04   # writes keeper/dryrun/record-qvol.jsonl
node scripts/verify-vol.mjs --dir keeper/dryrun --line realized --rulebook keeper/rulebooks/qvol.json
```

or the `qvol-dryrun` workflow (node v22.23.1, `contents: read`, no npm
install; it prints each line's date, value, variance and the sha256 of the
day's bars). `--anchor` is refused with `--dry-run`. `--daily <file>` (Binance
daily candles, the JSON array of `GET /api/v3/klines?interval=1d`) adds the
daily-candle comparison to a dry run; without it a dry run reads no daily
candle.

**Public check:** `node scripts/verify.mjs --dir ./trackrecord --series qvol`
(add `--recompute-only` to skip the RPC). It runs `scripts/verify-vol.mjs` on
the record and checks the first line's decision and the anchors.

**The display vault.** Deployed by `mark-vault-setup` (target `qvol`) with
deposit cap 0; its address goes to `keeper/leverage-vaults.json`, entry `qvol`
(mark method `{"mode":"step"}`). `open-deposits` is refused for `qvol` before
any RPC call. The leg marks it to n6 = floor(value × 1,000,000) (the record
value cut to the contract's unit, no rounding) as `setNav(step, n6)`, in steps
within the contract's 25% bound, each read back — only after the day's line is
anchored, only when the vault's `symbol()` is `qVOL`, its `keeper()` is the key
and its `depositCap()` is 0. **First mark:** the vault starts at 1.000000, so
the first run after the deployment takes several steps, one transaction each
(16 for a value of 28.4); every later day moves it by the day's change only.

**Fork rehearsal** (local only, no key; one fork at a time on the machine):

```bash
anvil --fork-url https://sepolia-rpc.giwa.io --fork-block-number <a block of the day before yesterday> --port 8599 --host 127.0.0.1 &
node keeper/test/rehearse-qvol.mjs --rpc http://127.0.0.1:8599 --out <dir>
```

The fork block is one mined the day before yesterday (UTC, before 23:50), the
stand-in decision's effective day: the fork's clock starts there, so the
decision is anchored on its effective day, as `scripts/verify.mjs` requires.
Before each of the two runs the script sets the fork's clock to that run's
clock (00:25 UTC of the line's day), so each line is anchored on its own day.

It works in temporary copies of this repository (the real `trackrecord/` and
`keeper/dryrun/` are never touched), with two fresh addresses impersonated on
the fork and, in each copy, a stand-in inception decision anchored on the fork
only. It deploys the display vault with `keeper/deploy-mark-vault.mjs` (cap 0),
runs the leg on yesterday's and today's lines (UTC; run it after 00:05 UTC) in
its fork mode (`--anchor --rpc … --from …`: the line, the
`scripts/verify-vol.mjs` gate, the anchor, the marks), checks the
copy's record with `scripts/verify.mjs --series qvol` on the fork, then the
refusals one run each (a cap above 0, no decision, `open-deposits`, another
vault's symbol) and the freshness watchdog on the copy's record. The leg's fork
mode writes under `keeper/dryrun/` only and is refused without both `--rpc`
(a local node) and `--from`.

### What can go wrong in the qVOL leg

| Symptom | What it means | What to do |
| --- | --- | --- |
| `qvol: NOT IN FORCE …`, exit 0 | inception null, the decision not in the ledger yet, or before `inception.date` 00:00 UTC — and no line yet | expected until the decision is anchored and its first day has begun. |
| `qvol: the inception decision … is anchored, but … — the series cannot start`, exit 2 | the anchored decision does not match the files: the rulebook JSON's sha256 is not in it, the document changed, or its effective date is not the day before `inception.date` | nothing was read or written. Restore `keeper/rulebooks/qvol.json` to the bytes the decision pins; if the pinned bytes are wrong, anchor a postponement decision. Never edit an anchored decision. The missed days are written `late` later. |
| `qvol: … already holds N line(s), so the series has started — …`, exit 2 | the rulebook JSON or the ledger changed after the first line | nothing was written. Revert the edit: a pinned value changes only by a new decision. |
| `qvol: Binance (data-api.binance.vision) failed while … — nothing written for D`, exit 1 | Binance unreachable or failing (each call: 3 tries, 30 s each) | nothing written for D or later; the series waits. The next run continues from the last line and writes the missed days `late`. No other source stands in. |
| `Binance says <day> has not ended …, but the runner's clock is … more than a day later — the source is stuck`, exit 1 | Binance's clock or bars are stuck | nothing written. Check https://data-api.binance.vision/api/v3/time; the next run continues. |
| `qvol: two fetches of <day> differ`, exit 1 | Binance answered differently twice | nothing written; the next run fetches again. |
| `qvol: <day> has N of 1440 1-minute bars; missing …` then `… is incomplete and not accepted`, exit 1 | a gap in Binance's bars | the series waits. If the gap is real, add the printed acceptance entry with an `id` to `keeper/vol-index-gaps.json` — a public commit, so an owner confirmation. Bars are never filled. |
| `qvol: independent recompute (scripts/verify-vol.mjs) rejected line D — nothing appended, nothing anchored, no mark`, exit 1 | the keeper and the verifier disagree | the run refuses: nothing was appended. Read the FAIL lines; if they name the rulebook JSON, it does not match the record's rule. Otherwise stop the step and report — one of the two implementations is wrong. |
| `qvol: line #N D is written but its anchor failed: … — no mark; the next run anchors it first`, exit 1 | the anchor transaction failed after the line was appended | the line is on disk and committed by "Commit records". The next run anchors every unanchored line first, in order, then writes new lines; the vault is not marked until the last line is anchored. If it repeats, check the key's gas. |
| `… its anchor failed: no receipt for the anchor of #N 0x… within 300 s …`, exit 1 | no receipt in 5 minutes (`RECEIPT_TIMEOUT_MS`) | look the transaction up on the explorer. Nothing to do: the next run anchors the line again first; if the first transaction was mined after all, the line has two anchor transactions with the same calldata — harmless, the anchors file names the later one. |
| `qvol: SOURCE CHANGED — line #N D was built from the bars of <day> (…, canonical text sha256 A), but the source now serves … sha256 B — … The line is anchored …`, exit 1; the entry `{"series":"qvol","day":…,"check":"refetch","recorded":A,"served":B}` on stderr | the bars of the last line's day, fetched again before the series continues, are not the bars the line records | nothing written. Fetch the day from `https://data-api.binance.vision/api/v3/klines` and compare its canonical text (docs/vol-index.md) with the line's `source`. If Binance changed the day after the line was written: add the printed entry with an `id`, a `note` and `confirmedAt` to `keeper/vol-index-source-checks.json` (owner confirmation); the next run continues and the line stays as written. |
| `qvol: SOURCE CHANGED — … — #N has no anchor and is not anchored …`, exit 1 | a line without an anchor records bars that Binance does not serve (a line appended by hand, or Binance changed the day before the line was anchored) | nothing sent. Find who committed the line. A line the source does not confirm is removed, with every line after it, by a commit; the next run writes those days again from Binance (`late`). The keeper never anchors such a line, whatever the source-check file says. |
| `qvol: DAILY CLOSE DIFFERS — the 1-minute bars close <day> at X, Binance's daily candle closes it at Y …`, exit 1; the entry `{"series":"qvol","day":…,"check":"daily-close","minuteClose":X,"dailyClose":Y}` on stderr | Binance's two forms of the same day disagree (or no closed daily candle) | nothing written. Compare both at the source (`interval=1m` and `interval=1d`). If the 1-minute bars are right: add the printed entry with `id`, `note`, `confirmedAt` to `keeper/vol-index-source-checks.json`; the next run writes the line from the 1-minute bars, as the definition says. Otherwise the series waits. |
| `qvol: the record does not verify: … — nothing sent, nothing appended, no mark`, exit 2 | `scripts/verify-vol.mjs` rejects the record as a whole, or a line is dated after the runner's clock, is a dry-run line, or names another decision | read the FAIL lines and `git log -p trackrecord/record-qvol.jsonl`. Restore the file from history: an anchored line is never edited or removed; a line that is not anchored and not the keeper's is removed by a commit. The next run continues and writes missed days `late`. |
| `qvol: line #N … has no anchor in trackrecord/anchors-qvol.jsonl, but line #M after it has one`, `the anchor of #N … names … but line #N is … — the line changed after it was anchored`, `… names an anchor of #N …, a line the record does not hold`, exit 2 | the record and the anchors file no longer agree | nothing sent. Restore both files from the repository's history; the keeper writes an anchor entry only after its transaction's receipt. |
| `qvol: the anchor of #N D in trackrecord/anchors-qvol.jsonl (0x…) was sent by … / does not carry qxpi-qvol:… — it is not the keeper's anchor of that line`, exit 2 | the anchors file names a transaction the keeper did not send for that line | nothing sent. Find who wrote the entry; restore the file from history. A transaction that is simply gone (a reorg) is not a refusal: the keeper anchors that line again and goes on. |
| `the anchor of #N D (0x…) is not on chain any more (dropped, as by a reorg) — #N is anchored again`, exit 0 | the node no longer knows the anchor transaction; the keeper sent a new one and appended a second entry for the line | the run goes on, but the old entry stays in `trackrecord/anchors-qvol.jsonl` and every reader's `scripts/verify.mjs --series qvol --rpc` fails on it ("not found on chain"). See "A dropped anchor" below the table. |
| `qvol: … its anchor failed: the node answered the transaction hash …, but the signed transaction hashes to …` / `the receipt for … names the transaction …`, exit 1 | the node's answer does not name the transaction the keeper signed | no anchor entry, nothing marked. Use another endpoint if it repeats; the next run anchors the line again (if the signed transaction was mined, a second one with the same calldata is harmless). |
| `qvol: NOT IN FORCE: the inception decision … is in trackrecord/decisions.jsonl, but its anchor transaction … is not on chain / was sent by … / is not a self-send / does not carry qxdec:… / did not succeed`, exit 1 | the ledger line is not backed by the keeper key's decision anchor | nothing read from Binance, nothing written. Look the transaction up on the explorer and read the ledger's history. A ledger line without its anchor is removed; the decision is anchored with the `anchor-decision` workflow. |
| `qvol: NOT IN FORCE: inception.decision "…" is not an inception decision of this series`, exit 0 (exit 2 once the record has a line) / `decision … is effective from X in the ledger, not on the date in its id`, exit 2 | the rulebook names a decision of another form, or the ledger line was edited | nothing written. Correct the inception commit so the rulebook names the series' own anchored decision; restore the ledger from history. |
| `qvol: the chain failed while reading …`, exit 1 | the GIWA endpoint did not answer a transaction lookup | nothing written. The next run reads it again. |
| `qVOL vault marks FAILED after line #N was written and anchored: REFUSED: keeper/leverage-vaults.json qvol names …, but its deployTx …`, exit 1 | the registry entry does not name the vault the keeper itself deployed (no deployTx, not on chain, another key's, not a creation, another contract, another block) | nothing marked. Compare the entry with `keeper/mark-vaults.jsonl` and the explorer; correct the entry (a public commit). The next run marks the vault. |
| `qVOL vault marks FAILED … no receipt for setNav step k/n 0x… within 300 s` / `setNav step k/n reverted` | a mark step without a receipt in 5 minutes, or one that reverted | the line is written and anchored. The next run reads `navPerShare` and goes on from it; no step is sent twice. |
| `--anchor requested but KEEPER_PK is not set — lines are written unanchored`, exit 0 | the step ran without the key | restore the secret; the next run anchors the lines first. The watchdog reports the unanchored lines. |
| `qVOL vault marks FAILED after line #N was written and anchored: REFUSED: vault … has deposit cap C, not 0`, exit 1 | the display vault's deposit cap was raised | no mark is sent while the cap is not 0. The inception decision does not allow a cap above 0: the owner sets it back to 0 (a decision if the timelock owns the vault). The next run marks the vault once the cap is 0. |
| `qVOL vault marks FAILED … is "…", not qVOL` / `keeper is …, not the signer` | the registry entry points at another vault, or the vault's keeper is another key | nothing was marked. Correct `keeper/leverage-vaults.json` from `keeper/mark-vaults.jsonl` (a public commit). |
| `qVOL vault marks FAILED … the value … is below 0.000001` | n6 = 0 | the vault cannot show it; nothing sent. |
| `qVOL runs only on node v22.23.1 …`, exit 1 | the step's runtime is not the registered one (setup failed or the version changed) | nothing was run. Fix the step's setup; the next run writes the missed day `late`. |
| watchdog: `qvol: no record-qvol.jsonl …h after its first line's day …` | 16 h after E + 1 00:00 UTC with no line | read the last `paper-index` run's qVOL step: `NOT IN FORCE` means the decision is not on main; a refusal means the JSON or ledger does not match it. |
| watchdog: `qvol: stale …` / `qvol: line seq N (D) has no anchor txHash` | no line 40 h after D 00:00 UTC / an unanchored line | as for the leverage leg: read the last run; the next run with the key writes the missed days `late` and anchors the unanchored lines first. |

**A dropped anchor (reorg).** The keeper handles the chain side by itself; a
person handles the file:

1. Do nothing before the keeper's next run. That run logs `the anchor of #N D
   (0x<old>) is not on chain any more … — #N is anchored again`, sends a new
   anchor and appends a second entry for line N (`0x<new>`).
2. Check on the GIWA Sepolia explorer that `0x<old>` is not on the chain and
   that `0x<new>` is the keeper's self-send with calldata `qxpi-qvol:` and line
   N's hash.
3. Remove the entry with `0x<old>` from `trackrecord/anchors-qvol.jsonl` in one
   commit whose message is the dated record: the date, `qvol #N D`, the
   dropped hash `0x<old>`, the new hash `0x<new>`, and "dropped by a reorg,
   anchored again by the keeper". Change nothing else in that commit. The
   keeper accepts the file afterwards: every entry still names its line.
4. Run `node scripts/verify.mjs --dir ./trackrecord --series qvol --rpc
   https://sepolia-rpc.giwa.io`: it passes again. Until step 3 every reader's
   `--rpc` check fails on the dead entry.

## Retired testnet vaults — deposits closed

Two GIWA Sepolia vaults are left out of the redeployment: qDV
(`QuadrixVault`, `0xdf54c6b518335825947d90a941c706e26531a502`) and QBV v3
(`QuadrixBasketVault`, `0xa908c180be8d58f223a220da98dd71db0f0be45d`). Their
deposits close and their redemptions stay open. `keeper/close-old-vaults.mjs`
(workflow `old-vaults-close`, dry run unless `live` + `EXECUTE`) calls
`setDepositsPaused(true)` on qDV and `setPerTxCreateCap(0)` on QBV v3 (that
deployment has no `openCreation()`), and appends each transaction to
`keeper/old-vaults.jsonl` ("sent", then "mined" with the value before and
after). A vault that already reads closed is skipped, so a re-run sends
nothing. A "sent" line without a "mined" line: read the value on chain before
re-running. There is no reopen action in the workflow.

## CoinGecko access — blocked endpoint, optional key, fallback (2026-09-29)

From the 2026-09-29 run, the keyless CoinGecko `coins/markets` endpoint answers
**HTTP 403 at CloudFront ("Request blocked")** — the top-500 pull and every
category pull. A browser User-Agent and an empty `x-cg-demo-api-key` header did
not lift it; per-coin `/coins/{id}` answered 429 after a handful of calls, so
rebuilding a category from per-coin lookups (hundreds of calls) is not an
option on the keyless tier.

**What `keeper/paper-index.mjs` does when CoinGecko is unreachable**

| Day | Behaviour | Record says |
| --- | --- | --- |
| mark-to-market (every leg) | prices from CoinPaprika tickers (top 500 for the markets map; the full list for qAI's names outside it). A qAI held name with no price stops the run | `sources.marketsSource: "coinpaprika + coingecko cache <date>"` (the snapshot supplies listing dates only — never a price); qAI also `sources.categorySource: "unavailable (HTTP 403); held names priced from coinpaprika, membership not read"` |
| reconstitution due, default | **deferred** — the rulebooks' own fallback ("membership frozen at the last reconstitution"; CoinPaprika is "price only, no reconstitution"). The day is written as a mark-to-market line; `lastReconQuarter` is left as it was, so the next run tries again | `sources.reconstitutionDeferred: {quarter, policy: "freeze", reason, retry: "next run"}` |
| reconstitution due, `PAPER_INDEX_DEGRADED_RECON=cache` | reconstitutes from CoinPaprika numbers + the newest CoinGecko snapshot's listing dates and category membership. **Not what the anchored rulebooks say — enabling it is a rule decision for the owner**, made by adding that env line to the workflow step(s). No snapshot → the run fails as before | `sources.categorySource: "coingecko cache <date>"` |

Barbell holds no screened names and never defers.

**Snapshots.** `keeper/cg-snapshot/` holds the last-known-good CoinGecko pulls
reduced to id, symbol and ath/atl dates (no prices). It exists because
`keeper/cache/` is gitignored and empty on every GitHub runner. A run with a
live CoinGecko pull rewrites the file for that pull and the workflow commits it;
the directory was seeded on 2026-09-29 from the operator's local
`keeper/cache/` (markets 2026-09-28, AI categories 2026-09-22, DeFi category
2026-09-16).

**Adding a key** (the account and plan are the owner's; nothing here creates one):

1. On coingecko.com, create a Demo (free) or paid API key under the owner's account.
2. Store it as a repository secret — the command prompts for the value, so it
   never lands in shell history, chat or an issue:
   `gh secret set COINGECKO_API_KEY --repo sungkuuu/quadrix-track-record`
3. A paid (Pro) key also needs `COINGECKO_API_PLAN: pro` in the paper-index
   workflow steps' `env:` (Pro keys use `pro-api.coingecko.com` and the
   `x-cg-pro-api-key` header; Demo keys use `api.coingecko.com` and
   `x-cg-demo-api-key`). The steps already pass `COINGECKO_API_KEY`.
4. Dispatch `paper-index` and check the next line's `sources.marketsSource` is
   `"coingecko"`. With the secret absent the keeper makes exactly the keyless
   calls it always made.

Other CoinGecko callers not covered by this: `keeper/basket-plan.mjs` (source
A of the reconstitution plan — it degrades to "partial" and source B is
CoinPaprika) and `keeper/update-nav.mjs` (qX20 NAV, CoinPaprika top-80 fallback).

## The site's copy of the record — check 7 of the watchdog (2026-12-23)

`https://quadrix.finance/record` prints a command that downloads the verifier
from the site and runs it on the site's copy of this record. The site's build
makes that copy, from a fixed list of files. The watchdog, scheduled every six
hours, runs that command with `--recompute-only` and counts the anchor lines.
It runs the two scripts only when they are versions from this repository, old
or new. `scripts/watchdog-site.mjs` says which failures it does not count, and
what it does not see. To run it by hand, at the top of a clone with the whole
history:

```bash
node scripts/watchdog.mjs --no-wait
```

From 2026-11-07 to 2026-12-23 the page's command ended in `FAILED` for anyone
who ran it: the site's build did not copy the files of the qVOL series. The
files were in this repository, and no line of the record changed. This check
was written to catch that kind of fault.

| Symptom | What it means | What to do |
| --- | --- | --- |
| watchdog: `site: the check it gives its visitors fails …` | the command does not pass on the site's copy, or a file that it needs is not there | run `node scripts/verify.mjs --dir ./trackrecord --recompute-only` here. **It fails too:** the record is wrong. Start from the FAIL lines it prints. **It passes:** the site's copy is wrong, not the record. For each file the line calls missing or not served, check that it is on the list of files the site's build copies. Add it if it is not, then deploy the site. If every file is on the list, deploy the site again: the copy is older than a postponed opening or than a first line that came late, or its build missed a file or left it empty. |
| the same line with `VERIFIED, but N records and M anchor lines` | the copy has a record without its anchor line, an anchor line without its record, or two anchor lines for one record | the page's command names the record or the file. It names nothing when one record has two anchor lines and both are on the chain. If the watchdog also reports a missing anchor here, that comes first: the next run of its job adds the anchor. The LIVE job does not: it anchors only the record it has just written. If one record has two anchor lines here, see "A dropped anchor (reorg)" above. If this repository has one anchor line for each record, the copy is older than the line it lacks, and the site's next build brings it. If the message is still there after that build, a file is not on the site's list. |
| watchdog: `site: the check it gives its visitors was not run …` | on the last of three tries the site gave no verifier. The line ends with the reason; the `note:` lines say what the tries before it gave | open the address in a browser. **It does not open:** the site is down. **It opens:** wait for the watchdog's next run. If that run reports the same, the site turns the runner away: find the rule that does so at the site's host, and run the check by hand until it is changed. |
| the same line with `is no version of scripts/… from this repository` | the site served a script that main has never had, and a visitor who followed the page may have run it. The watchdog has not. Someone has changed the site, or the site was built from other files than those on main | act at once, also when the site serves a right script by now. Do not run the script; save it with `curl` while it is there. **The line also says that main could not be fetched:** the script can be a version newer than the watchdog's checkout. In a fresh clone, `git log -m --oneline --find-object=<git hash> -- scripts/<name>`, with both from the line, lists the commits that brought it in or replaced it. If there is one, nothing is wrong; no output, or `unable to resolve`, means that there is none. **Otherwise** look at the site's deployments at its host. If there is one that nobody here made, take that access away, then deploy the site again. If all are ours, find the build that took the script from somewhere else than main, then deploy the site again. |
| watchdog: `could not run the check the site gives its visitors: … the whole history is not here …` | the watchdog looks the site's scripts up in the history of this repository, and its checkout has none or only a part | in the workflow: put `fetch-depth: 0` back in the checkout step. By hand: `git fetch --unshallow`, or run it in a clone. |
| the same line with another reason, or an issue whose log stops after `series: …` or `checks 1 to 6: …` | check 7 broke off: git or the temporary folder failed, or the step came to its limit of 30 minutes or ran out of memory. The other six checks were done, and what they found is in the issue | wait for the watchdog's next run. If check 7 breaks off again, run the watchdog by hand, as above, and see where it stops. |
| `note: site: try 1 of 3 failed …` and no `site:` problem | a dropped connection, or a deployment of the site between two reads | nothing. If the note says `is no version of scripts/…`, look the script up as above. |
| `note: site: not counted until …` | a new series has its first line, and the site's copy is older than that line | nothing before the time it names. If the site's next build does not bring the series, the watchdog counts it. |

## Exclusion list

`EXCLUDE` in `keeper/update-nav.mjs` (mirrored as `QX20_EXCLUDE` in `keeper/paper-index.mjs`, the base set qDEFI · qREV · qAI and Triens' Quality sleeve reuse (Barbell has no universe screen)) is matched by uppercase ticker; dated changes are gated by run date — `LEGACY_EXCLUDE` (nine tickers, excluded through 2026-09-30, decision 2026-09-23-qx20-exclusion-list) and `EXCLUDE_FROM` (XAUT, gold-pegged like PAXG, excluded from 2026-10-01, decision 2026-09-28-qx20-xaut-exclusion; EURSAFO and USDY, tokenised RWA/money-market shares, U, OUSD and USDGO, stablecoins, RETH, a staking derivative, JLP, an LP token, and WBNB, a wrapped token, excluded from 2027-01-01, decision 2026-12-29-qx20-eight-exclusions) — so each takes effect at the first run of its month, the monthly reconstitution (2026-10 for the nine and XAUT, 2027-01 for the eight); `keeper/test/exclusion-list.test.mjs` checks the dates and that the two lists are the same; the site keeps its own copies: `src/pages/Engine.tsx` `DEMO_OPTIONS` (where PAXG is) and `scripts/gen-qx20-series.mjs`; `src/engine/indexEngine.ts` holds only the ten base names, the legacy nine and the dated additions.

## Manual run (local)

```bash
export KEEPER_PK=0x...            # testnet burner only
node keeper/update-nav.mjs
```

Add `KEEPER_ACK_MOVE=true` to bypass the sanity gate locally. Commit the
resulting `keeper/state.json` and the appended `keeper/nav-marks.jsonl` line —
an uncommitted local run desynchronises CI (failure mode 5).

## Known limitations

- **Alerting depends on GitHub.** If Actions itself is down, no run happens and
  no alert fires. There is no external heartbeat monitor.
- **`contents: write` cannot be narrowed to one file.** As long as keeper state
  lives in `main`, the token can write anywhere in the repo. Moving state out of
  the repository, or to a bot branch merged after verification, is the long-term
  fix; it is not the current priority.
- **No paging.** Email, via GitHub issue notifications, is the only channel.
  Nothing wakes anyone up, which is correct while the vault holds test assets
  and stale NAV is the worst outcome.

## Record format changes

New fields only: existing fields keep their names and meaning, and a line without
a new field means what it meant before. `keeper/qx20-daily.jsonl` is rebuilt from
chain every day, so its line for the current UTC day changes as marks arrive, and
a past close gains the new fields if its ledger line reaches main late (a push
that failed, failure mode 5, applied by hand).

| Date | File | Change | Lines it applies to |
|---|---|---|---|
| 2026-10-27 (merged) | `keeper/nav-marks.jsonl`, `keeper/qx20-daily.jsonl` | `members: [{symbol, weight, price}]` — the model book held after the mark, at the prices that mark used; weight = units × price ÷ the sum over the members with a price, 4 decimals; a member without a price is listed with weight and price `null` (failure mode 6). `keeper/update-nav.mjs` writes it on each new ledger line. `scripts/qx20-marks-from-chain.mjs` copies it, with the ledger line's `priceSource`, onto the daily close whose transaction is that ledger line's `txHash` (`keeper/qx20-members.mjs`, test `keeper/test/qx20-members.test.mjs`). A missing or unparsable ledger stops the rebuild. | Ledger lines appended by keeper runs after this change reached main, and the closes that are one of those marks. Earlier closes, and any close whose mark is not on a ledger line with members, carry neither field — their book lives only in the git history of `keeper/state.json`. |

## Override log

| Date (UTC) | Move | Source | Reason | Operator |
| --- | --- | --- | --- | --- |
| 2026-09-14 | from par 1.000000 to the model level (≈+21%, clamped to ≤1.24×) | redeploy | vault redeployed with a reentrancy guard at 0x2A165501ddA6e430fF98E82682f53CA8465Bb21f; the new contract starts at par while the model index continues — one acknowledged post to converge. Superseded vault 0x1d1115b961832dd921be78cf1362a531b69bcaa0 keeps its marks | keeper operator |
| 2026-10-21 | from par 1.000000 to the model level (≈+26.4%, clamped to ≤1.24×) | redeploy | vault redeployed at 0xFd6180b9D0b2C77A2785E32527f8DB20e3Bc7F9c; the new contract starts at par while the model index continues — one acknowledged post (step 7, to 1.240000) and one unacknowledged post to converge (step 7b, to 1.263772). Superseded vault 0x2A165501ddA6e430fF98E82682f53CA8465Bb21f keeps its marks | keeper operator |
| 2026-12-08 | from par 1.000000 to the model level (≈-26.4%, clamped to ≥0.76×) | redeploy | vault redeployed at 0xeF929BeAd856a29DaFF87dbf39276a98BCF6fBA1; the new contract starts at par while the model index continues — one acknowledged post (step 7, to 0.760000) and one unacknowledged post to converge (step 7b, to 0.736246). Superseded vault 0xFd6180b9D0b2C77A2785E32527f8DB20e3Bc7F9c keeps its marks | keeper operator |

## Alert-path drills

The alert path is only worth having if it has been fired at least once. To
re-drill: branch, replace the `Post NAV` step's command with `exit 1`, push, run
the workflow on that ref, then delete the branch. A successful run on `main`
closes whatever the drill opened.

| Date (UTC) | Result |
| --- | --- |
| 2026-07-22 | Full cycle verified in the private repository, before the move — failure opened [sungkuuu/quadrix#1](https://github.com/sungkuuu/quadrix/issues/1) with the keeper log attached; a second failure commented on the same issue instead of opening a new one; a successful run on `main` closed it automatically. |
| 2026-09-14 | In this repository, the watchdog: a run with `simulate: stale` opened [#1](https://github.com/sungkuuu/quadrix-track-record/issues/1); the next clear run closed it. |
| — | The other alert labels have not been drilled here. The alerts that fired on real failures, each with its log, are in [this repository's issues](https://github.com/sungkuuu/quadrix-track-record/issues?q=is%3Aissue). |
