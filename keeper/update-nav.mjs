/**
 * qX20 index NAV keeper.
 *
 * Runs the public engine methodology (top-20 by market cap after exclusions,
 * 60% single-asset cap) against live market data, marks the portfolio to
 * market, and posts the resulting NAV to the QuadrixIndexVault on GIWA
 * Sepolia. Band rebalancing: the model book is only re-weighted when a
 * constituent drifts more than REBALANCE_BAND from target (or the membership
 * changes), so turnover — and the friction cost it would carry on mainnet —
 * stays minimal. Model units persist in state.json so the index level is
 * continuous across runs.
 *
 * Membership is reconstituted at the first run of each calendar month, with no
 * notice period (see the comment at the reconstitution step). The keeper key
 * also signs the record and decision anchors and the QBV fee poke — see
 * keeper/RUNBOOK.md, failure mode 3.
 *
 * Usage: KEEPER_PK=0x... node keeper/update-nav.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient, createPublicClient, http, defineChain, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sendNonceSafe } from './nonce-race.mjs';
import { bookMembers } from './qx20-members.mjs';

// 2026-09-14: redeployed with a reentrancy guard and a corrected header —
// superseded 0x1d1115b961832dd921be78cf1362a531b69bcaa0 (its marks stay on chain).
const VAULT = '0xeF929BeAd856a29DaFF87dbf39276a98BCF6fBA1';
const KEEPER_DIR = path.dirname(fileURLToPath(import.meta.url));
const STATE_PATH = path.join(KEEPER_DIR, 'state.json');
// state.json is a working file — it is overwritten every run so the model book
// stays continuous. The record of what was actually posted is the append-only
// ledger below, which is never rewritten. Keeping the two apart is what lets
// this repository keep saying "nothing here is edited after the fact".
const MARKS_PATH = path.join(KEEPER_DIR, 'nav-marks.jsonl');

const giwaSepolia = defineChain({
  id: 91342,
  name: 'GIWA Sepolia',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://sepolia-rpc.giwa.io'] } },
});

const ABI = parseAbi([
  'function setNav(uint256 newNavPerShare, uint256 indexLevel) external',
  'function navPerShare() view returns (uint256)',
]);

// Same universe rules as the site's engine demo (indexEngine DEFAULT_EXCLUSIONS
// + the 2026 additions from the Engine page).
const EXCLUDE = new Set([
  'USDT', 'USDC', 'BUSD', 'DAI', 'FEI', 'TUSD', 'USDP', 'WBTC', 'LEO',
  'OKB',
  'USDS', 'USDE', 'USD1', 'PYUSD', 'FDUSD', 'USDD', 'USDF', 'RLUSD', 'USDT0', 'USDG',
  'WETH', 'STETH', 'WSTETH', 'WEETH', 'WBETH', 'CBBTC', 'BSC-USD', 'JITOSOL',
  'SUSDE', 'SUSDS', 'BTCB', 'KHYPE', 'USDTB', 'BFUSD', 'SYRUPUSDC', 'PAXG',
  'WBT', 'BGB', 'GT', 'KCS', 'FIGR_HELOC', 'USYC', 'BUIDL',
]);
// Nine tickers the engine's default list carried without a stated category
// (rulebook Q1). Decision 2026-09-23-qx20-exclusion-list (owner): they leave the
// list at the first run of 2026-10, the scheduled monthly reconstitution. Until
// then they stay excluded so the record before that run is the rule as anchored.
const LEGACY_EXCLUDE = new Set(['LTC', 'XMR', 'DASH', 'ZEC', 'PIVX', 'XVG', 'KMD', 'OMG', 'TON']);
const LEGACY_EXCLUDE_UNTIL = '2026-09-30';
// The mirror of LEGACY_EXCLUDE: names that join a stated category at a scheduled
// reconstitution, not on the first run after the commit. Each entry is excluded
// on and after `from` (UTC date, inclusive).
// XAUT (Tether Gold) is a gold-pegged token, the category PAXG already sits in.
// Decision 2026-09-28-qx20-xaut-exclusion (owner): excluded from the first run of
// 2026-10, the same run that lifts the nine legacy tickers.
// Eight names of categories the list already has, inside one of the two windows
// fetchMarkets() reads on 2026-12-28: EURSAFO and USDY (tokenised RWA/
// money-market shares), U, OUSD and USDGO (stablecoins), RETH (staking
// derivative), JLP (LP token), WBNB (wrapped). Decision
// 2026-12-29-qx20-eight-exclusions: excluded from the first run of 2027-01, the
// monthly reconstitution.
const EXCLUDE_FROM = [
  { symbol: 'XAUT', from: '2026-10-01' },
  { symbol: 'EURSAFO', from: '2027-01-01' },
  { symbol: 'USDY', from: '2027-01-01' },
  { symbol: 'U', from: '2027-01-01' },
  { symbol: 'OUSD', from: '2027-01-01' },
  { symbol: 'USDGO', from: '2027-01-01' },
  { symbol: 'RETH', from: '2027-01-01' },
  { symbol: 'JLP', from: '2027-01-01' },
  { symbol: 'WBNB', from: '2027-01-01' },
];
const isExcluded = (symbol, dateStr = new Date().toISOString().slice(0, 10)) =>
  EXCLUDE.has(symbol) ||
  (dateStr <= LEGACY_EXCLUDE_UNTIL && LEGACY_EXCLUDE.has(symbol)) ||
  EXCLUDE_FROM.some((e) => e.symbol === symbol && dateStr >= e.from);
const TOP_N = 20;
const MAX_WEIGHT = 0.6;
/** Abort rather than post a NAV that moves more than this in one run. The
 *  contract enforces ±25%; this stops well short so a bad feed surfaces as a
 *  failed run instead of a silently clamped, wrong NAV. */
const SANITY_MOVE_PCT = 15;
/** Re-weight only when a constituent drifts this far from target (5%p). */
const REBALANCE_BAND = 0.05;
/** Membership rank buffers: incumbents stay until they fall below EXIT_RANK,
 *  outsiders force their way in only above ENTRY_RANK — so a coin oscillating
 *  around rank 20 doesn't churn in and out every run. */
const ENTRY_RANK = 17;
const EXIT_RANK = 23;

/** Which upstream actually supplied the prices — reported in failure output so
 *  an operator can tell a real market move from one source disagreeing. */
let priceSource = 'none';

async function fetchMarkets() {
  // CoinGecko first, CoinPaprika fallback (CG throttles datacenter IPs).
  try {
    const res = await fetch(
      'https://api.coingecko.com/api/v3/coins/markets' +
        '?vs_currency=usd&order=market_cap_desc&per_page=60&page=1'
    );
    const raw = await res.json();
    if (Array.isArray(raw)) {
      priceSource = 'coingecko';
      return raw.map((c) => ({
        symbol: String(c.symbol).toUpperCase(),
        price: c.current_price,
        marketCap: c.market_cap,
      }));
    }
  } catch { /* fall through */ }
  const res = await fetch('https://api.coinpaprika.com/v1/tickers?quotes=USD&limit=80');
  const raw = await res.json();
  if (!Array.isArray(raw)) throw new Error('all market sources failed');
  priceSource = 'coinpaprika';
  return raw.map((c) => ({
    symbol: String(c.symbol).toUpperCase(),
    price: c.quotes?.USD?.price,
    marketCap: c.quotes?.USD?.market_cap,
  }));
}

function applyCap(weights, cap) {
  const w = new Map(weights.map((x) => [x.symbol, x.weight]));
  const capped = new Set();
  for (let i = 0; i < weights.length; i++) {
    let excess = 0;
    for (const [s, v] of w) {
      if (!capped.has(s) && v > cap) {
        excess += v - cap;
        w.set(s, cap);
        capped.add(s);
      }
    }
    if (excess <= 0) break;
    const uncapped = [...w].reduce((t, [s, v]) => (capped.has(s) ? t : t + v), 0);
    if (uncapped <= 0) break;
    for (const [s, v] of w) if (!capped.has(s)) w.set(s, v + (v / uncapped) * excess);
  }
  return weights.map((x) => ({ symbol: x.symbol, weight: w.get(x.symbol) }));
}

/** Buffered membership: keep incumbents while rank ≤ EXIT_RANK, force in
 *  outsiders at rank ≤ ENTRY_RANK, fill remaining seats by best rank. */
function targetMembership(ranked, incumbents) {
  const rank = new Map(ranked.map((m, i) => [m.symbol, i + 1]));
  let members = incumbents.filter((s) => (rank.get(s) ?? Infinity) <= EXIT_RANK);
  for (const m of ranked.slice(0, ENTRY_RANK)) {
    if (!members.includes(m.symbol)) members.push(m.symbol);
  }
  if (members.length > TOP_N) {
    members = members.sort((a, b) => rank.get(a) - rank.get(b)).slice(0, TOP_N);
  }
  for (const m of ranked) {
    if (members.length >= TOP_N) break;
    if (!members.includes(m.symbol)) members.push(m.symbol);
  }
  return new Set(members);
}

function targetWeights(markets, incumbents) {
  const ranked = markets
    .filter((m) => !isExcluded(m.symbol) && m.marketCap > 0 && m.price > 0)
    .sort((a, b) => b.marketCap - a.marketCap);
  const members = targetMembership(ranked, incumbents);
  const eligible = ranked.filter((m) => members.has(m.symbol));
  const total = eligible.reduce((s, m) => s + m.marketCap, 0);
  const raw = eligible.map((m) => ({ symbol: m.symbol, weight: m.marketCap / total }));
  return applyCap(raw, MAX_WEIGHT);
}

async function main() {
  const pk = process.env.KEEPER_PK;
  if (!pk) throw new Error('KEEPER_PK not set');

  const markets = await fetchMarkets();
  const prices = Object.fromEntries(markets.map((m) => [m.symbol, m.price]));

  // Mark the existing model book to market.
  let level = 1.0;
  let units = null;
  const state = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : null;
  const weights = targetWeights(markets, state?.units ? Object.keys(state.units) : []);
  if (state?.units) {
    let value = 0;
    let missing = [];
    for (const [sym, u] of Object.entries(state.units)) {
      if (prices[sym] > 0) value += u * prices[sym];
      else missing.push(sym);
    }
    // A held constituent absent from the feed is left out of the valuation and
    // the run continues: the NAV posted is low by that weight if the move stays
    // inside the sanity gate, and its drift check below is NaN, so it is not
    // rebalanced away either. RUNBOOK failure mode 6.
    if (missing.length) console.warn('constituents without a live price (dropped):', missing);
    level = value;
    units = state.units;
  }

  // Reconstitution is MONTHLY — the published rule, and until 2026-08-21 not
  // the implemented one. This job is scheduled every six hours so the on-chain
  // NAV stays fresh, but re-examining membership on every run is a different
  // index: on the 2017–2026 backtest it swapped constituents roughly twice as
  // often, returned slightly less and traded more than the monthly rule. (That
  // comparison was run outside this repository and is not reproducible from
  // it.) Between reconstitutions the book is marked to market and only the
  // drift band can move it.
  //
  // The reconstitution happens at the FIRST RUN of each calendar month, with no
  // notice period and no announcement: the 2026-09-01 run swapped one
  // constituent, and the only traces are that run's log line and the
  // state.json diff. Until 2026-10-27 the ledger line carried the NAV, not the
  // membership; from the first run after that it also carries the members (see below). The
  // seven-day announcement rule belongs to the basket-vault registry, not to
  // this keeper.
  const month = new Date().toISOString().slice(0, 7);
  const isReconstitution = state?.reconstitutedIn !== month;
  const heldSymbols = units ? Object.keys(units) : [];

  const activeWeights = isReconstitution || !units
    ? weights
    : applyCap(
        // Between reconstitutions the membership is frozen; only the cap-weights
        // among the incumbents are refreshed.
        markets
          .filter((m) => heldSymbols.includes(m.symbol) && m.marketCap > 0 && m.price > 0)
          .map((m, _i, arr) => ({
            symbol: m.symbol,
            weight: m.marketCap / arr.reduce((t, x) => t + x.marketCap, 0),
          })),
        MAX_WEIGHT
      );

  const targets = Object.fromEntries(activeWeights.map((w) => [w.symbol, w.weight]));
  let rebalance = units === null;
  if (units !== null) {
    const wanted = Object.keys(targets);
    if (isReconstitution && (heldSymbols.length !== wanted.length || wanted.some((s) => !(s in units)))) {
      rebalance = true; // membership change, at a reconstitution
    } else {
      for (const [sym, u] of Object.entries(units)) {
        const drifted = (u * prices[sym]) / level;
        if (Math.abs(drifted - targets[sym]) > REBALANCE_BAND) {
          rebalance = true;
          break;
        }
      }
    }
  }
  if (rebalance) {
    units = Object.fromEntries(
      activeWeights.map((w) => [w.symbol, (level * w.weight) / prices[w.symbol]])
    );
  }
  console.log(
    rebalance
      ? `rebalanced to target weights (${isReconstitution ? 'monthly reconstitution' : 'drift band'})`
      : `within band — book held, zero turnover${isReconstitution ? ' (reconstitution: membership unchanged)' : ''}`
  );

  const account = privateKeyToAccount(pk);
  const publicClient = createPublicClient({ chain: giwaSepolia, transport: http() });
  const wallet = createWalletClient({ account, chain: giwaSepolia, transport: http() });

  const current = await publicClient.readContract({
    address: VAULT, abi: ABI, functionName: 'navPerShare',
  });
  let nav = BigInt(Math.round(level * 1e6));
  let override = null;

  // A move this large is either a genuine market event or — far more likely —
  // a bad price feed. Silently clamping to the contract's bound would post a
  // wrong NAV and hide the cause, so stop and let the run go red instead.
  const movePct = (Number(nav) / Number(current) - 1) * 100;
  if (Math.abs(movePct) > SANITY_MOVE_PCT) {
    // The threshold cannot tell a bad feed from a genuine crash, so it does not
    // try — it stops and hands the operator everything needed to decide.
    const movers = Object.entries(units)
      .map(([c, u]) => [c, (u * prices[c]) / level])
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([c, w]) => `${c} ${(w * 100).toFixed(1)}% @ ${prices[c]}`)
      .join(', ');
    console.error(
      [
        '',
        '=== KEEPER HALTED — NAV not posted ===',
        `  timestamp     ${new Date().toISOString()}`,
        `  price source  ${priceSource}`,
        `  onchain NAV   ${Number(current) / 1e6}`,
        `  computed NAV  ${Number(nav) / 1e6}`,
        `  move          ${movePct.toFixed(2)}%  (threshold ±${SANITY_MOVE_PCT}%)`,
        `  book          ${movers}`,
        `  rebalanced    ${rebalance}`,
        '',
        '  Operator: see keeper/RUNBOOK.md before overriding.',
        '',
      ].join('\n')
    );
    // The only way past this gate is a human re-running the workflow with the
    // override input set — a deliberate, attributable act recorded in the run
    // log and in state.json, not a silent retry.
    if (process.env.KEEPER_ACK_MOVE !== 'true') {
      throw new Error(
        `refusing to post NAV: ${movePct.toFixed(2)}% move exceeds the ±${SANITY_MOVE_PCT}% threshold`
      );
    }
    console.warn(`OPERATOR OVERRIDE: posting the ${movePct.toFixed(2)}% move anyway.`);
    override = { movePct, priceSource, previousNav: Number(current) / 1e6 };
  }

  // Respect the contract's ±25% per-update bound; repeated runs converge.
  const hi = (current * 124n) / 100n;
  const lo = (current * 76n) / 100n;
  if (nav > hi) nav = hi;
  if (nav < lo) nav = lo;

  // Before the transaction: nothing after it may throw before the ledger line is written.
  const members = bookMembers(units, prices);

  // The key is shared with the other senders: a nonce race is resent under a
  // fresh nonce, anything else is thrown (keeper/nonce-race.mjs).
  const hash = await sendNonceSafe(() => wallet.writeContract({
    address: VAULT, abi: ABI, functionName: 'setNav', args: [nav, nav],
  }));
  await publicClient.waitForTransactionReceipt({ hash });

  const postedAt = new Date().toISOString();

  fs.writeFileSync(
    STATE_PATH,
    JSON.stringify({ updatedAt: postedAt, level, units, priceSource, override,
      reconstitutedIn: isReconstitution ? month : (state?.reconstitutedIn ?? month) }, null, 2) + '\n'
  );

  // Append-only ledger of every mark this keeper has posted from this
  // repository (since 2026-08-21; earlier marks exist only as on-chain events).
  // One line, one on-chain transaction — so the NAV of any past mark can be
  // checked against the chain without trusting state.json's current contents.
  // From the first run after 2026-10-27 the line also carries members — symbol, weight and price
  // of the book held after this mark, at this mark's prices (qx20-members.mjs).
  // Earlier lines do not: their model book lives only in the git history of
  // state.json.
  fs.appendFileSync(
    MARKS_PATH,
    JSON.stringify({
      postedAt,
      vault: VAULT,
      chainId: 91342,
      navFrom: Number(current) / 1e6,
      navTo: Number(nav) / 1e6,
      level: Number(level.toFixed(6)),
      priceSource,
      override,
      txHash: hash,
      members,
    }) + '\n'
  );
  console.log(`nav ${Number(current) / 1e6} -> ${Number(nav) / 1e6} (level ${level.toFixed(6)})`, hash);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
