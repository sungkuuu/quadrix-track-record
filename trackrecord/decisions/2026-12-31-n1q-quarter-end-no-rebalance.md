# N1Q — no rebalance at the 2026-12-31 quarter end

**Decided:** 2026-12-31 (UTC), before the quarter-end day closed. **Effective:**
2026-12-31 — nothing in the book changes on that date or because of this
document. **Applies to:** the 2026-12-31 quarter end only. **Series:**
`trackrecord/record-live.jsonl`.

## What this records

The rule in force since 2026-09-01 (`2026-09-01-rebalancing-band-removed`) is
that the book is rebalanced to target at quarter ends and at no other time.

At the 2026-12-31 quarter end the manager leaves the book as it is. This
document records that departure from the rule. It is the second in a row: the
book was not rebalanced at the 2026-09-30 quarter end either
(`2026-10-01-n1q-quarter-end-no-rebalance`). That document named the 2026-12-31
quarter end as the next rebalance to target; it does not take place. The book has
not been rebalanced to target since the live record began on 2026-09-01.

## The book when this was decided

From the live record, seq 118 (date 2026-12-29, observed 2026-12-30T06:14:12Z),
the latest record when this was written: balances as read on chain at the
observation time, priced at the 2026-12-29 daily closes. Each weight is the
record's value for the sleeve (`valueUSDT`, or `cashUSDT` for working capital)
divided by `aumUSDT`, rounded to two decimals. Targets are those of
`2026-08-21-n1dv-allocation`.

| Sleeve | Target | Held | Difference |
| --- | --- | --- | --- |
| Working capital (held as USDC) | 30% | 39.65% | +9.65 pp |
| BTC (held as WBTC) | 25% | 20.19% | −4.81 pp |
| ETH (held as WETH) | 20% | 16.42% | −3.58 pp |
| HYPE | 15% | 15.05% | +0.05 pp |
| PENDLE | 5% | 3.56% | −1.44 pp |
| AERO | 5% | 5.13% | +0.13 pp |

The record dated 2026-12-31, due to be written on the following day, will show
the weights at the quarter end itself.

## The decision

The book is left as it stands. The largest difference from target is 9.65
percentage points, in working capital; at the 2026-09-30 quarter end the largest
was 2.67.

The reason is the size of the trade. At the values of seq 118, bringing every
sleeve to target would move about 37 USDT from the sleeves above target to the
sleeves below it, and the manager judges that too small an amount to trade for.

## What does not change

| Item | Status |
| --- | --- |
| Target weights | as set on 2026-08-21 |
| Quarter-end rule | stays as published: rebalance to target at quarter ends and at no other time |
| Drift band | none, as since 2026-09-01 |

## What this is not

It is not a rule change, and it is not a tested choice. No backtest stands behind
skipping this rebalance; it is a judgement, recorded when made.

The simulation published on the site is a model of the rule, not of the book:
it resets the simulated book to target on every quarter-end date, with no
exception for 2026-09-30 or 2026-12-31. The live record shows the book as it was
held.

## Verifying

From the root of the record repository:

```
node -e '
const rows = require("fs").readFileSync("trackrecord/record-live.jsonl", "utf8")
  .split("\n").filter(Boolean).map((l) => JSON.parse(l));
const r = rows.find((r) => r.seq === 118);
const pct = (v) => (100 * v / r.aumUSDT).toFixed(2) + "%";
console.log("seq", r.seq, r.date, r.observedAt);
console.log("  cash", r.book.cashUSDT, pct(r.book.cashUSDT));
for (const p of r.book.positions) console.log("  " + p.symbol, p.qty, pct(p.valueUSDT));'
shasum -a 256 trackrecord/decisions/2026-12-31-n1q-quarter-end-no-rebalance.md
```

The first command selects the record by `seq` and prints each quantity and
weight. Compare the document hash against the anchor transaction this file's
entry in /trackrecord/decisions.jsonl names.
