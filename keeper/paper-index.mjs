/**
 * Paper-index keeper for qREV (Revenue Index), qDEFI (DeFi Index), and the
 * two sleeve baskets Barbell (BTC / working capital) and Triens (BTC /
 * working capital / Quality).
 *
 * These are RULES-ONLY index levels: no vault, no capital, not in force until
 * an owner decision anchors an inception date (keeper/rulebooks/{index}.json
 * `inception` is null until then). This script computes what the index level
 * WOULD be, daily, so a track record exists before any money follows it —
 * same "pipeline before capital" posture as scripts/track-record.mjs.
 *
 * Two indexes, two rulebooks (keeper/rulebooks/qrev.json, qdefi.json), two
 * independent record chains (trackrecord/record-{index}.jsonl). Never
 * concatenated, never backfilled — a day the run misses is simply absent.
 *
 * Reconstitution is QUARTERLY (first run after 00:00 UTC on Jan/Apr/Jul/Oct
 * 1st). Between reconstitutions there is no trading and no drift band: the
 * book is only marked to market. See keeper/rulebooks/*.json for every
 * parameter as data, and docs/paper-index.md for the full write-up.
 *
 * Usage:
 *   node keeper/paper-index.mjs --index qrev    --dry-run
 *   node keeper/paper-index.mjs --index qdefi   --dry-run
 *   node keeper/paper-index.mjs --index qai     --dry-run
 *   node keeper/paper-index.mjs --index barbell --dry-run
 *   node keeper/paper-index.mjs --index triens  --dry-run
 *   node keeper/paper-index.mjs --index qrev --dry-run --as-of 2026-10-01  # rehearse a date (dry run only)
 *   node keeper/paper-index.mjs --index qrev             # writes trackrecord/
 *   KEEPER_PK=0x... node keeper/paper-index.mjs --index qrev --anchor
 *
 * qAI (2026-09-22, qai.json): a market-cap sector tracker of the AI theme,
 * the same family as qDEFI. Two differences from every other leg here. (a) Its
 * universe needs BOTH classification sources to agree on the run day —
 * CoinMarketCap's AI-family tag union INTERSECT CoinGecko's
 * artificial-intelligence / ai-agents categories — so the keeper reads CMC's
 * unauthenticated public listing endpoint (no API key exists in this
 * repository) and freezes membership if either source is unreachable. (b) It
 * can hold CASH: the cap is a HARD cap and empty seats are not refilled, so a
 * quarter with fewer than N eligible names, or a residue the cap cannot
 * redistribute, sits in a constant 1.0 cash unit earning nothing (qai.md §6,
 * D8 draft). Cash rides in `units.__CASH__` at price 1 so the tolerance and
 * mark-to-market code paths treat it as one more position, exactly as the
 * research engine does; the record reports it as a top-level `cashWeight`.
 * NOT IN FORCE: qai.json has `inception: null` and the workflow step is
 * disabled.
 *
 * Sleeve indexes (2026-09-22, barbell.json / triens.json): Barbell and Triens
 * hold sleeves, not a single ranked basket — a monetary sleeve (BTC alone, a
 * list and not a screen), a working-capital sleeve, and for Triens a Quality
 * sleeve screened out of the SAME universe and the same data path as qREV,
 * with one gate qREV does not have (issuance <= holder revenue) and no
 * valuation ranking. Sleeve weights reset at the quarterly reconstitution and
 * drift in between; there is no band and no conditional switch.
 *
 * The working-capital sleeve has no asset to hold: there is no fiat-backed
 * stablecoin canonical on GIWA yet. The PAPER record therefore holds a proxy
 * — a synthetic $1 unit accruing the 3-month T-bill rate daily (FRED DTB3,
 * keeper/working-capital.mjs) — and stamps `wcProxy: "DTB3"` on every record
 * line so the level is never read as a held asset. Neither index is in force:
 * both rulebooks are drafts, `inception` is null in both, and the workflow
 * steps for them are disabled until an inception decision is anchored.
 *
 * --dry-run writes to keeper/dryrun/{state,record,anchors}-{index}.* instead
 * of keeper/state-{index}.json / trackrecord/{record,anchors}-{index}.jsonl,
 * and (unlike the real path) does not de-duplicate by date, so it can be run
 * more than once in a single day to exercise both the reconstitution and the
 * mark-to-market code paths.
 *
 * --anchor mirrors scripts/track-record.mjs's anchor step exactly (GIWA
 * Sepolia, self-send, calldata-as-commitment) but with prefix `qxpi-{index}:`
 * instead of `qxtr:`. It is a genuine no-op — skipped with a clear log line —
 * whenever KEEPER_PK is not set, in dry-run or otherwise.
 *
 * Basket marking (2026-09-16, keeper/basket-mark.mjs): a rulebook whose
 * `basket` block names a deployed QuadrixBasketVault makes the run, after the
 * record is written and anchored, post navPerShare and every constituent's
 * reference price to that vault (band-stepped) and, on a reconstitution day, write
 * keeper/pending-registry-{index}.json with the registry change it would
 * announce. `--index qx20` runs ONLY that leg for qX20: its book is
 * keeper/state.json (written by update-nav.mjs, which keeps marking the
 * NAV-tracker vault and is not changed); no record line, no anchor. A book
 * name with no usable price defers that run's marks (deferBasketMarks,
 * 2026-09-30) rather than marking the vault without it. A mark that fails
 * after the record and anchor (markAfterRecord, 2026-10-01) exits 1 without
 * taking either of them with it.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createWalletClient, createPublicClient, http, defineChain, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { markBasket } from './basket-mark.mjs';
import { sendNonceSafe } from './nonce-race.mjs';
import { readJsonl, unanchoredLines, anchorUnanchored } from './late-anchor.mjs';
import { rankingFor } from './rulebook-schedule.mjs';
import { loadDTB3, rateOn, accrue, WC_PROXY_ID } from './working-capital.mjs';
import { evaluateSpecialSituation } from './special-situation.mjs';
import { listingSuccession, proxyAgeDays as listingAgeDays, reconciledListingAge, reconcileIssuance } from './source-reconciliation.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const CACHE_DIR = path.join(HERE, 'cache');
const DRYRUN_DIR = path.join(HERE, 'dryrun');
/** The committed copy of FRED DTB3 (keeper/working-capital.mjs). */
const WC_SNAPSHOT_DIR = path.join(HERE, 'wc-snapshot');
const TRACKRECORD_DIR = path.join(ROOT, 'trackrecord');

fs.mkdirSync(CACHE_DIR, { recursive: true });
fs.mkdirSync(DRYRUN_DIR, { recursive: true });

// --------------------------------------------------------------- CLI + args
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const INDEX = opt('--index', null);
if (!['qrev', 'qdefi', 'qai', 'qx20', 'barbell', 'triens'].includes(INDEX)) {
  console.error('usage: node keeper/paper-index.mjs --index qrev|qdefi|qai|qx20|barbell|triens [--dry-run] [--anchor]');
  process.exit(2);
}
/** Indexes whose book is a set of sleeves rather than one ranked basket. */
const SLEEVE_INDEXES = new Set(['barbell', 'triens']);
const DRY_RUN = flag('--dry-run');
const DO_ANCHOR = flag('--anchor');
/** --as-of YYYY-MM-DD (dry run only): run the rules as if today were that
 *  date — the quarter boundary, the dated rulebook schedules (qREV N15, the
 *  qAI chain-rule sunset, the qX20 exclusion dates) and every trailing window
 *  resolve against it — on today's market data. It exists to rehearse a
 *  reconstitution before its day (e.g. `--as-of 2026-10-01` on 2026-09-29
 *  against a copy of the live state in keeper/dryrun/). Refused without
 *  --dry-run: a real record line is always stamped with the real date. */
const AS_OF = opt('--as-of', null);
if (AS_OF != null) {
  if (!DRY_RUN) {
    console.error('--as-of is a dry-run rehearsal option; refusing to write a real record under a simulated date');
    process.exit(2);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(AS_OF) || Number.isNaN(Date.parse(AS_OF + 'T00:00:00Z'))) {
    console.error(`--as-of must be YYYY-MM-DD (got ${AS_OF})`);
    process.exit(2);
  }
}

/** Test hook, dry run only: PAPER_INDEX_TEST_DROP_SYMBOL=SYM[,SYM...] deletes
 *  those symbols from the day's price map right after it is built, so the
 *  missing-price path (RUNBOOK failure mode 6) can be rehearsed on real data
 *  without editing a cache file. Without --dry-run it is ignored, with a line
 *  saying so: it can never change what a live run records or posts. */
function testDropSymbols(raw, dryRun) {
  const syms = String(raw ?? '')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (syms.length && !dryRun) {
    console.warn('PAPER_INDEX_TEST_DROP_SYMBOL is set but this is not a --dry-run — ignored');
    return [];
  }
  return syms;
}
const TEST_DROP_SYMBOLS = testDropSymbols(process.env.PAPER_INDEX_TEST_DROP_SYMBOL, DRY_RUN);
function applyTestDrop(priceMap) {
  for (const sym of TEST_DROP_SYMBOLS) {
    const had = sym in priceMap;
    delete priceMap[sym];
    console.warn(`  [test] PAPER_INDEX_TEST_DROP_SYMBOL: ${sym} ${had ? 'removed from' : 'was not in'} today's price map (dry run only)`);
  }
}

const RULEBOOK = JSON.parse(fs.readFileSync(path.join(HERE, 'rulebooks', `${INDEX}.json`), 'utf8'));

const STATE_PATH = DRY_RUN
  ? path.join(DRYRUN_DIR, `state-${INDEX}.json`)
  : path.join(HERE, `state-${INDEX}.json`);
const RECORDS_PATH = DRY_RUN
  ? path.join(DRYRUN_DIR, `record-${INDEX}.jsonl`)
  : path.join(TRACKRECORD_DIR, `record-${INDEX}.jsonl`);
const ANCHORS_PATH = DRY_RUN
  ? path.join(DRYRUN_DIR, `anchors-${INDEX}.jsonl`)
  : path.join(TRACKRECORD_DIR, `anchors-${INDEX}.jsonl`);

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** `ruby -e 'sleep N'` pacing, per instruction — never the shell `sleep`. Used
 *  only in front of CoinGecko calls that are not already cached, to stay
 *  inside the free-tier rate limit. */
function pace(seconds) {
  try {
    execFileSync('ruby', ['-e', `sleep ${seconds}`]);
  } catch {
    // ruby unavailable — fall back to a busy-wait-free JS sleep via Atomics
    const ms = seconds * 1000;
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  }
}

function todayUTC() {
  return AS_OF ?? new Date().toISOString().slice(0, 10);
}

/** Dry run only: every candidate a reconstitution evaluated, with its gates,
 *  written next to the dry-run record so two code versions can be compared
 *  name by name (keeper/dryrun/eval-{index}.json, git-ignored). The real run
 *  keeps printing the same ledger to its log and writes no such file. */
function dumpEvaluation(dateStr, evaluated, members, extra = {}) {
  if (!DRY_RUN) return;
  const out = {
    index: INDEX,
    date: dateStr,
    asOf: AS_OF,
    members: [...members],
    evaluated: (evaluated ?? []).map(({ gate, ...rest }) => ({ ...rest, gate })),
    ...extra,
  };
  fs.writeFileSync(path.join(DRYRUN_DIR, `eval-${INDEX}.json`), JSON.stringify(out, null, 2) + '\n');
}

function daysBefore(dateStr, days) {
  return new Date(Date.parse(dateStr + 'T00:00:00Z') - days * 86_400_000).toISOString().slice(0, 10);
}

// ------------------------------------------------------------------ caching
function cacheGet(key, ttlMs) {
  const p = path.join(CACHE_DIR, key);
  if (!fs.existsSync(p)) return null;
  const age = Date.now() - fs.statSync(p).mtimeMs;
  if (age > ttlMs) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}
function cacheSet(key, data) {
  fs.writeFileSync(path.join(CACHE_DIR, key), JSON.stringify(data));
}
/** ttlMs: how long a cached response is considered fresh. Historical
 *  (date-specific) responses are cached "forever" (10 years) since they never
 *  change; daily-changing ones (markets, categories, protocol lists) get a
 *  same-day TTL so a second dry-run in one session reuses them. */
const DAY = 24 * 60 * 60 * 1000;
const FOREVER = 3650 * DAY;

/** Retries a 429 (rate limit) with backoff — CoinGecko's free tier throttles
 *  hard on back-to-back calls (observed while testing both indexes
 *  sequentially with a cold cache). Any other non-OK status fails fast. */
async function fetchJSON(url, opts, retries = 3) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, opts);
    if (r.ok) return r.json();
    if (r.status === 429 && attempt < retries) {
      pace(8 * (attempt + 1));
      continue;
    }
    throw new Error(`HTTP ${r.status} for ${url}`);
  }
}

// ------------------------------------------- CoinGecko access (2026-09-29)
// From 2026-09-29 the keyless public `coins/markets` endpoint answers
// HTTP 403 at CloudFront ("Request blocked") for the whole run — top-500 and
// category pulls alike — while `/ping`, `/simple/price` and
// `/coins/categories/list` still answer 200 and per-coin `/coins/{id}` answers
// a 429 rate limit after a handful of calls. A browser User-Agent or an empty
// `x-cg-demo-api-key` header did not lift the block (probes 2026-09-29).
//
// Optional key: when COINGECKO_API_KEY is set (a repo secret, see
// keeper/RUNBOOK.md "CoinGecko access"), every CoinGecko call sends it in the
// header CoinGecko documents for the plan — `x-cg-demo-api-key` against
// api.coingecko.com (Demo, the default) or `x-cg-pro-api-key` against
// pro-api.coingecko.com (COINGECKO_API_PLAN=pro). The key rides in a header,
// never in the URL, so it cannot leak into a log line or an error message.
// Unset or empty: exactly the keyless calls this file always made.
const CG_KEY = (process.env.COINGECKO_API_KEY || '').trim();
const CG_PLAN = (process.env.COINGECKO_API_PLAN || '').trim().toLowerCase() === 'pro' ? 'pro' : 'demo';
const CG_BASE = CG_KEY && CG_PLAN === 'pro' ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3';
const CG_OPTS = CG_KEY ? { headers: { [CG_PLAN === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key']: CG_KEY } } : undefined;
const cgUrl = (pathAndQuery) => CG_BASE + pathAndQuery;

/** What a reconstitution does when a source that DECIDES membership is not
 *  live on the day: the CoinGecko top-500 pull for qREV and Triens' Quality
 *  sleeve (cap / volume / listing age / circulating supply all come from it),
 *  the CoinGecko category pull for qDEFI and qAI.
 *
 *  `freeze` (default) is the rulebooks as anchored: qdefi.json / qai.json
 *  dataSources.sectorClassification.fallback "none — membership is frozen at
 *  the last reconstitution", and every rulebook's marketCapPriceVolume fallback
 *  "CoinPaprika tickers (price only, no reconstitution)". The day is written
 *  as a mark-to-market line with `sources.reconstitutionDeferred`, the state
 *  keeps its old `lastReconQuarter`, and the next run tries the
 *  reconstitution again — the same retry the code already had when a source
 *  threw, except that the day now has a record line instead of none.
 *
 *  `cache` (PAPER_INDEX_DEGRADED_RECON=cache) reconstitutes anyway: CoinPaprika
 *  for price / market cap / volume / circulating supply (market cap ÷ price —
 *  the free tickers carry no circulating_supply field), the newest CoinGecko
 *  snapshot for listing dates and category membership, the snapshot's date
 *  stamped into `sources`. That is NOT what the anchored rulebooks say; it is
 *  here so the owner can choose it, and choosing it is a rule decision.
 *  With no snapshot at all, `cache` fails the run loudly, as before. */
const DEGRADED_RECON = (process.env.PAPER_INDEX_DEGRADED_RECON || '').trim().toLowerCase() === 'cache' ? 'cache' : 'freeze';

/** Last-known-good CoinGecko snapshots, committed so a GitHub runner (whose
 *  keeper/cache/ is empty on every run — it is gitignored and no cache step
 *  restores it) still has one. Only what a degraded day cannot get anywhere
 *  else is kept: id, symbol and the ath/atl dates behind the listing-age
 *  proxy. No prices, market caps or volumes — a stale price must never mark a
 *  book. Same file names as keeper/cache/ (`cg-markets-top500-<date>.json`,
 *  `cg-category-<id>-<date>.json`); the newest date on or before the run day
 *  across the two directories wins, keeper/cache/ first on a tie. */
const CG_SNAPSHOT_DIR = path.join(HERE, 'cg-snapshot');

function latestCgSnapshot(prefix, dateStr) {
  const re = new RegExp(`^${prefix.replace(/[-]/g, '\\-')}(\\d{4}-\\d{2}-\\d{2})\\.json$`);
  let best = null;
  for (const [dir, where] of [[CACHE_DIR, 'keeper/cache'], [CG_SNAPSHOT_DIR, 'keeper/cg-snapshot']]) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      const m = re.exec(f);
      if (!m || m[1] > dateStr) continue;
      if (best && best.date >= m[1]) continue;
      try {
        const rows = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        // A usable snapshot is a non-empty array of rows with a symbol (test
        // harnesses have left 140-byte stubs in keeper/cache/ before).
        if (Array.isArray(rows) && rows.length > 0 && rows.every((r) => r && typeof r.symbol === 'string')) {
          best = { date: m[1], rows, where: `${where}/${f}` };
        }
      } catch {
        // unreadable file: not a snapshot
      }
    }
  }
  return best;
}

/** On a live CoinGecko success (never in a dry run — the directory is
 *  tracked), keep one snapshot per prefix: write today's, drop older ones. */
function writeCgSnapshot(prefix, dateStr, rows) {
  if (DRY_RUN) return;
  try {
    fs.mkdirSync(CG_SNAPSHOT_DIR, { recursive: true });
    const slim = rows.map((r) => ({ id: r.id, symbol: r.symbol, athDate: r.athDate ?? null, atlDate: r.atlDate ?? null }));
    fs.writeFileSync(path.join(CG_SNAPSHOT_DIR, `${prefix}${dateStr}.json`), JSON.stringify(slim) + '\n');
    for (const f of fs.readdirSync(CG_SNAPSHOT_DIR)) {
      if (f.startsWith(prefix) && f !== `${prefix}${dateStr}.json` && /^\d{4}-\d{2}-\d{2}\.json$/.test(f.slice(prefix.length))) {
        fs.unlinkSync(path.join(CG_SNAPSHOT_DIR, f));
      }
    }
  } catch (e) {
    console.warn(`  could not write CoinGecko snapshot ${prefix}${dateStr}: ${e.message} (the record is unaffected)`);
  }
}

/** CoinPaprika tickers (all of them, not the top 500: qAI holds names that
 *  can sit below any fixed cut), fetched once per run. Rows are shaped like
 *  the CoinGecko rows; circulating supply is market cap ÷ price. */
let cpTickerRows = null;
async function fetchCoinPaprikaRows() {
  if (cpTickerRows) return cpTickerRows;
  const raw = await fetchJSON('https://api.coinpaprika.com/v1/tickers?quotes=USD');
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('CoinPaprika tickers returned no rows');
  cpTickerRows = raw
    .slice()
    .sort((a, b) => (a.rank || Infinity) - (b.rank || Infinity))
    .map((c) => {
      const q = c.quotes?.USD ?? {};
      return {
        id: c.id,
        symbol: String(c.symbol).toUpperCase(),
        price: q.price,
        marketCap: q.market_cap,
        volume24h: q.volume_24h,
        circulatingSupply: q.market_cap > 0 && q.price > 0 ? q.market_cap / q.price : null,
        athDate: null,
        atlDate: null,
        // §9 trigger A's price leg (keeper/special-situation.mjs) — log only.
        priceChange24h: q.percent_change_24h ?? null,
      };
    });
  return cpTickerRows;
}

// ------------------------------------------------------- market data (CG/CP)
let marketsSource = 'none';
/** True when the day's top-500 rows did not come from CoinGecko. */
let marketsDegraded = false;
/** Per CoinGecko category: where the day's rows came from (record: sources.categorySource). */
const categorySources = {};

/** CoinGecko coins/markets, paginated to top 500 (2 pages of 250 — the free
 *  tier's per_page ceiling). CoinPaprika fallback is PRICE ONLY (per spec):
 *  it cannot reconstruct market-cap rank well enough to drive a
 *  reconstitution, only to mark an already-held book. */
async function fetchCoinGeckoMarketsTop500(dateKey) {
  const key = `cg-markets-top500-${dateKey}.json`;
  const cached = cacheGet(key, DAY);
  if (cached) {
    marketsSource = 'coingecko (cached)';
    return cached;
  }
  try {
    const pages = [];
    for (const page of [1, 2]) {
      const url = cgUrl(`/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=${page}&sparkline=false`);
      const raw = await fetchJSON(url, CG_OPTS);
      if (!Array.isArray(raw)) throw new Error('unexpected CoinGecko markets shape');
      pages.push(...raw);
      pace(2);
    }
    const rows = pages.map((c) => ({
      id: c.id,
      symbol: String(c.symbol).toUpperCase(),
      price: c.current_price,
      marketCap: c.market_cap,
      volume24h: c.total_volume,
      circulatingSupply: c.circulating_supply,
      athDate: c.ath_date,
      atlDate: c.atl_date,
      // §9 trigger A's price leg (keeper/special-situation.mjs) — log only.
      priceChange24h: c.price_change_percentage_24h ?? null,
    }));
    marketsSource = 'coingecko';
    cacheSet(key, rows);
    writeCgSnapshot('cg-markets-top500-', dateKey, rows);
    return rows;
  } catch (e) {
    // CoinPaprika's top 500 by its own rank, the same cut as CoinGecko's. On a
    // mark-to-market day only the price is used. The other fields are filled
    // so that PAPER_INDEX_DEGRADED_RECON=cache has something to reconstitute
    // from; under the default (`freeze`) a reconstitution never reads them.
    // Listing dates come from the newest CoinGecko snapshot, matched by
    // symbol, and the source label names that snapshot's date.
    console.warn(`CoinGecko markets fetch failed (${e.message}) — falling back to CoinPaprika`);
    const cp = (await fetchCoinPaprikaRows()).slice(0, 500);
    marketsDegraded = true;
    const snap = latestCgSnapshot('cg-markets-top500-', dateKey);
    const snapBySym = snap ? bySymbol(snap.rows) : new Map();
    let dated = 0;
    const rows = cp.map((r) => {
      const s = snapBySym.get(r.symbol);
      if (!s) return { ...r };
      dated++;
      return { ...r, id: s.id ?? r.id, athDate: s.athDate ?? null, atlDate: s.atlDate ?? null };
    });
    marketsSource = snap ? `coinpaprika + coingecko cache ${snap.date}` : 'coinpaprika (price-only fallback)';
    console.warn(
      `  markets: ${rows.length} CoinPaprika rows` +
        (snap ? `, listing dates for ${dated} of them from ${snap.where}` : ', no CoinGecko snapshot for listing dates')
    );
    return rows;
  }
}

/** First (highest-market-cap, since CG's own array is already cap-sorted)
 *  occurrence per symbol wins — a handful of tickers collide (e.g. multiple
 *  small tokens sharing a symbol) and the big name should win the slot. */
function bySymbol(rows) {
  const m = new Map();
  for (const r of rows) if (!m.has(r.symbol)) m.set(r.symbol, r);
  return m;
}

/** The category pull, live or from today's keeper/cache/ file only. Throws
 *  when CoinGecko is unreachable; `categorySources[categoryId]` says which. */
async function fetchCoinGeckoCategoryLive(categoryId, dateKey) {
  const key = `cg-category-${categoryId}-${dateKey}.json`;
  const cached = cacheGet(key, DAY);
  if (cached) {
    categorySources[categoryId] = 'coingecko (cached)';
    return cached;
  }
  if (categorySources[categoryId]?.startsWith('unavailable')) {
    // Already failed once this run — do not hit a blocked endpoint twice.
    throw new Error(`CoinGecko category ${categoryId} ${categorySources[categoryId]}`);
  }
  pace(5); // breathing room after whatever CoinGecko call preceded this one
  const rows = [];
  for (const page of [1, 2]) {
    const url = cgUrl(`/coins/markets?vs_currency=usd&category=${categoryId}&order=market_cap_desc&per_page=250&page=${page}&sparkline=false`);
    let raw;
    try {
      raw = await fetchJSON(url, CG_OPTS);
    } catch (e) {
      categorySources[categoryId] = `unavailable (${e.message.replace(/ for https?:\/\/\S+/, '')})`;
      throw e;
    }
    if (!Array.isArray(raw) || raw.length === 0) break;
    rows.push(
      ...raw.map((c) => ({
        id: c.id,
        symbol: String(c.symbol).toUpperCase(),
        price: c.current_price,
        marketCap: c.market_cap,
        volume24h: c.total_volume,
        circulatingSupply: c.circulating_supply,
        athDate: c.ath_date,
        atlDate: c.atl_date,
      }))
    );
    pace(2);
  }
  cacheSet(key, rows);
  categorySources[categoryId] = 'coingecko';
  writeCgSnapshot(`cg-category-${categoryId}-`, dateKey, rows);
  return rows;
}

/** The category pull as a reconstitution reads it. Live first. When that
 *  fails and PAPER_INDEX_DEGRADED_RECON=cache, membership comes from the
 *  newest CoinGecko snapshot of the category (its date goes into
 *  `categorySources`, hence the record) and every number that gates or
 *  ranks — price, market cap, volume, circulating supply — from today's
 *  CoinPaprika row for the same symbol; only the listing dates are the
 *  snapshot's. A snapshot row CoinPaprika has no row for keeps null numbers
 *  and so fails the market-cap gate. No snapshot at all: the run fails, as it
 *  always did. Under the default (`freeze`) main() never lets a
 *  reconstitution get here with the category down. */
async function fetchCoinGeckoCategory(categoryId, dateKey) {
  try {
    return await fetchCoinGeckoCategoryLive(categoryId, dateKey);
  } catch (e) {
    if (DEGRADED_RECON !== 'cache') throw e;
    const snap = latestCgSnapshot(`cg-category-${categoryId}-`, dateKey);
    if (!snap) {
      throw new Error(
        `CoinGecko category ${categoryId} unreachable (${e.message}) and no snapshot in keeper/cache/ or keeper/cg-snapshot/ — ` +
          'membership cannot be decided; run stopped, no record written'
      );
    }
    const cpBySym = bySymbol(await fetchCoinPaprikaRows());
    let joined = 0;
    const rows = snap.rows.map((s) => {
      const cp = cpBySym.get(s.symbol);
      if (cp) joined++;
      return {
        id: s.id,
        symbol: s.symbol,
        price: cp?.price ?? null,
        marketCap: cp?.marketCap ?? null,
        volume24h: cp?.volume24h ?? null,
        circulatingSupply: cp?.circulatingSupply ?? null,
        athDate: s.athDate ?? null,
        atlDate: s.atlDate ?? null,
      };
    });
    categorySources[categoryId] = `coingecko cache ${snap.date}`;
    console.warn(
      `  category ${categoryId}: CoinGecko unreachable — membership from ${snap.where} (${snap.rows.length} rows, ` +
        `snapshot ${snap.date}), numbers from CoinPaprika for ${joined} of them (PAPER_INDEX_DEGRADED_RECON=cache)`
    );
    return rows;
  }
}

/** market_cap / price at a past date, from CoinGecko's /history endpoint —
 *  which does NOT return circulating_supply directly (checked empirically,
 *  2026-09-15), only current_price/market_cap/total_volume. mcap/price is
 *  exactly the same proxy the Python backtest harness uses for its own
 *  point-in-time supply snapshots (qrev-backtest.py: `SUPPLY = mcap/price`),
 *  so this fallback is consistent with the reference implementation. */
async function coinGeckoHistoricalSupply(coingeckoId, dateStr) {
  const [y, m, d] = dateStr.split('-');
  const cgDate = `${d}-${m}-${y}`; // CoinGecko wants DD-MM-YYYY
  const key = `cg-history-${coingeckoId}-${dateStr}.json`;
  let data = cacheGet(key, FOREVER);
  if (!data) {
    // The free tier throttles hard right after a big paginated markets/
    // category pull. Pace BEFORE the call (not just after a success) and
    // retry once with a longer backoff on 429 before giving up.
    for (let attempt = 0; attempt < 3 && !data; attempt++) {
      pace(attempt === 0 ? 3 : 12);
      try {
        data = await fetchJSON(cgUrl(`/coins/${coingeckoId}/history?date=${cgDate}`), CG_OPTS);
        cacheSet(key, data);
      } catch (e) {
        if (attempt === 2) {
          console.warn(`  CoinGecko history fetch failed for ${coingeckoId} @ ${dateStr} (after ${attempt + 1} attempts): ${e.message}`);
          return null;
        }
      }
    }
  }
  const md = data?.market_data;
  if (!md?.current_price?.usd || !md?.market_cap?.usd) return null;
  return md.market_cap.usd / md.current_price.usd;
}

// -------------------------------------------------------------- DefiLlama
async function fetchDefiLlamaProtocols(dateKey) {
  const key = `defillama-protocols-${dateKey}.json`;
  const cached = cacheGet(key, DAY);
  if (cached) return cached;
  const data = await fetchJSON('https://api.llama.fi/protocols');
  cacheSet(key, data);
  return data;
}
async function fetchDefiLlamaChains(dateKey) {
  const key = `defillama-chains-${dateKey}.json`;
  const cached = cacheGet(key, DAY);
  if (cached) return cached;
  const data = await fetchJSON('https://api.llama.fi/chains');
  cacheSet(key, data);
  return data;
}
/** Per-protocol dailyHoldersRevenue series. Cached for the day — this is the
 *  one endpoint with NO fallback (rulebook §8: no substitute source exists
 *  for this definition), so a failure here drops that protocol's symbol for
 *  today's run rather than guessing. */
async function fetchDefiLlamaFeesSeries(slug, dateKey) {
  const key = `defillama-fees-${slug}-${dateKey}.json`;
  const cached = cacheGet(key, DAY);
  if (cached) return cached;
  try {
    const data = await fetchJSON(`https://api.llama.fi/summary/fees/${slug}?dataType=dailyHoldersRevenue`);
    const series = Array.isArray(data.totalDataChart) ? data.totalDataChart : [];
    cacheSet(key, series);
    return series;
  } catch (e) {
    console.warn(`  DefiLlama fees fetch failed for ${slug}: ${e.message}`);
    return null;
  }
}

function sumWindow(series, endDateStr, days) {
  const end = Date.parse(endDateStr + 'T00:00:00Z');
  const start = end - days * 86_400_000;
  let s = 0;
  for (const [ts, v] of series) {
    const t = ts * 1000;
    if (t >= start && t < end) s += Number(v) || 0;
  }
  return s;
}
/** Consecutive 30-day buckets ending at `endDateStr`, counted while positive
 *  — same bucketing as qrev-backtest.py's `months_positive` (30-day windows,
 *  not calendar months). */
function monthsPositive(series, endDateStr, maxMonths) {
  let n = 0;
  for (let k = 0; k < maxMonths; k++) {
    const bucketEnd = Date.parse(endDateStr + 'T00:00:00Z') - k * 30 * 86_400_000;
    const bucketStart = bucketEnd - 30 * 86_400_000;
    let s = 0;
    for (const [ts, v] of series) {
      const t = ts * 1000;
      if (t >= bucketStart && t < bucketEnd) s += Number(v) || 0;
    }
    if (s > 0) n++;
    else break;
  }
  return n;
}

// ------------------------------------------- §9 special-situation trigger log
/** CoinPaprika 24h % change by symbol — trigger A's SECOND price source, read
 *  only when the primary pull flags a held name (keeper/special-situation.mjs).
 *  When the primary pull itself was the CoinPaprika fallback there is no
 *  independent second source today, and the flagged name stays unconfirmed. */
async function fetchSecondSource24h(dateKey) {
  if (!String(marketsSource).startsWith('coingecko')) {
    throw new Error(`the primary price pull was ${marketsSource}; no independent second source this run`);
  }
  const key = `cp-tickers-24h-${dateKey}.json`;
  let data = cacheGet(key, DAY);
  if (!data) {
    const raw = await fetchJSON('https://api.coinpaprika.com/v1/tickers?quotes=USD&limit=500');
    data = {};
    for (const c of raw) {
      const sym = String(c.symbol || '').toUpperCase();
      const pct = c.quotes?.USD?.percent_change_24h;
      if (sym && !(sym in data) && Number.isFinite(pct)) data[sym] = pct; // rank order: the big name wins a shared ticker
    }
    cacheSet(key, data);
  }
  return new Map(Object.entries(data));
}

/** DefiLlama TVL series for a symbol, for trigger A's second leg: the
 *  symbol's highest-revenue adapter in qrev-protocol-map.json, then its parent
 *  protocol — the research study's own choice (docs/research/qrev/
 *  fetch-daily.py tvl_slug) — or the chain's TVL for a Chain row. Returns
 *  [[unixSeconds, usd], ...] or null. Called only for a flagged name. */
async function fetchSymbolTvlSeries(sym, dateKey) {
  const map = JSON.parse(fs.readFileSync(path.join(HERE, 'rulebooks', 'qrev-protocol-map.json'), 'utf8'));
  const rows = map.filter((r) => r.sym === sym).sort((a, b) => (Number(b.total1y) || 0) - (Number(a.total1y) || 0));
  if (!rows.length) return null;
  const top = rows[0];
  const tries =
    top.cat === 'Chain'
      ? [{ url: `https://api.llama.fi/v2/historicalChainTvl/${encodeURIComponent(top.name)}`, chain: true }]
      : [top.slug, (top.parent || '').replace('parent#', '')]
          .filter(Boolean)
          .map((s) => ({ url: `https://api.llama.fi/protocol/${encodeURIComponent(s)}`, chain: false }));
  for (const t of tries) {
    const key = `defillama-tvl-${sha256(t.url).slice(0, 16)}-${dateKey}.json`;
    let series = cacheGet(key, DAY);
    if (!series) {
      try {
        const j = await fetchJSON(t.url);
        series = t.chain
          ? (Array.isArray(j) ? j : []).map((x) => [Number(x.date), Number(x.tvl)])
          : (Array.isArray(j?.tvl) ? j.tvl : []).map((x) => [Number(x.date), Number(x.totalLiquidityUSD)]);
        cacheSet(key, series);
      } catch (e) {
        console.warn(`  §9 TVL fetch failed for ${sym} (${t.url}): ${e.message}`);
        continue;
      }
    }
    if (series.length >= 2) return series;
  }
  return null;
}

/** The record's `specialSituation` field, or null when this rulebook defines
 *  no trigger log (qDEFI, qAI, Barbell — unchanged). Never throws: a failure
 *  here is written into the field and the run continues, because this is a
 *  log and must not be able to cost the day's record. */
async function logSpecialSituation(held, marketsBySym, dateStr) {
  const def = RULEBOOK.specialEvents?.triggerLog;
  if (!def) return null;
  try {
    const supplyRegistry = JSON.parse(fs.readFileSync(path.join(HERE, 'supply', 'registry.json'), 'utf8'));
    const supplyWeekly = JSON.parse(fs.readFileSync(path.join(HERE, 'supply', 'supply-weekly.json'), 'utf8'));
    // The points added by decision 2026-12-30-primary-source-inputs apply from
    // 2027-01-01; until then this daily log reads every series as it ended.
    if (dateStr < '2027-01-01') {
      supplyWeekly.CAKE = {}; // it had no points before that decision
      for (const s of Object.values(supplyWeekly)) for (const d in s) if (d > '2026-09-13') delete s[d];
    }
    const res = await evaluateSpecialSituation({
      def,
      held,
      markets: marketsBySym,
      dateStr,
      supplyWeekly,
      supplyRegistry,
      fetchSecond24h: () => fetchSecondSource24h(dateStr),
      fetchTvlSeries: (sym) => fetchSymbolTvlSeries(sym, dateStr),
    });
    const [A, B, C] = res.triggers;
    console.log(
      `§9 trigger log (${def.rule}, log only): fired=${res.fired}` +
        ` · A ${A.evaluated ? `checked ${A.checked}, worst ${A.worst ? `${A.worst.symbol} ${A.worst.vsBtc24hPct}% vs BTC` : '—'}, hits ${A.hits?.length ?? 0}` : `not evaluated (${A.reason})`}` +
        ` · B ${B.evaluated ? `measured ${B.measured}, hits ${B.hits?.length ?? 0}` : `not evaluated (${B.reason}${B.latestSnapshot ? `; latest weekly snapshot ${B.latestSnapshot}` : ''})`}` +
        ` · C ${C.fired ? `no price: ${C.noPrice.join(',')}` : 'every held name priced'}` +
        (res.needsReview ? ' · NEEDS REVIEW' : '')
    );
    return res;
  } catch (e) {
    console.warn(`§9 trigger log failed (${e.message}) — recorded as not evaluated; the day's record is unaffected`);
    return { evaluated: false, mode: 'log-only', rule: def.rule, error: String(e?.message ?? e) };
  }
}

// --------------------------------------------------------- shared exclusions
// Same universe carve-outs as keeper/update-nav.mjs's EXCLUDE (qX20 rulebook
// §3), which both qREV and qDEFI's rulebooks reference wholesale.
const QX20_EXCLUDE_BASE = new Set([
  'USDT', 'USDC', 'BUSD', 'DAI', 'FEI', 'TUSD', 'USDP', 'WBTC', 'LEO',
  'OKB',
  'USDS', 'USDE', 'USD1', 'PYUSD', 'FDUSD', 'USDD', 'USDF', 'RLUSD', 'USDT0', 'USDG',
  'WETH', 'STETH', 'WSTETH', 'WEETH', 'WBETH', 'CBBTC', 'BSC-USD', 'JITOSOL',
  'SUSDE', 'SUSDS', 'BTCB', 'KHYPE', 'USDTB', 'BFUSD', 'SYRUPUSDC', 'PAXG',
  'WBT', 'BGB', 'GT', 'KCS', 'FIGR_HELOC', 'USYC', 'BUIDL',
]);
// Nine tickers carried without a stated category (qX20 rulebook Q1). Decision
// 2026-09-23-qx20-exclusion-list (owner): out of the list from the first run of
// 2026-10. The paper indexes reuse this base set before their own screens; none
// of the nine carries a DeFi, holder-revenue or AI classification today.
const QX20_LEGACY_EXCLUDE = new Set(['LTC', 'XMR', 'DASH', 'ZEC', 'PIVX', 'XVG', 'KMD', 'OMG', 'TON']);
const QX20_LEGACY_EXCLUDE_UNTIL = '2026-09-30';
// Mirror of the legacy gate: names added to a stated category, excluded on and
// after `from`. XAUT (Tether Gold) is gold-pegged, PAXG's category. Decision
// 2026-09-28-qx20-xaut-exclusion (owner): from the first run of 2026-10. It
// applies to every paper index through this shared set: qREV, qDEFI, qAI and
// Triens each take qX20 §3's categories in full, and PAXG is already here. None
// of them can draw XAUT from its sources today (qREV/Triens: not in the protocol
// map; qDEFI: not in CoinGecko's DeFi category; qAI: not in its AI categories).
// EURSAFO · USDY (tokenised RWA/money-market shares), U · OUSD · USDGO
// (stablecoins), RETH (staking derivative), JLP (LP token) and WBNB (wrapped):
// decision 2026-12-29-qx20-eight-exclusions, from the first run of 2027-01.
// On 2026-12-28 none of the eight is in the protocol map or in the top 500 of
// the two AI categories. EURSAFO, JLP and another OUSD (Origin Dollar, rank
// 276, itself a stablecoin) are in the DeFi category's top 500: JLP is already
// in QDEFI_EXTRA_EXCLUDE; EURSAFO has no DefiLlama match there and is under the
// volume and age floors; Origin Dollar is under the market-cap and volume floors.
const QX20_EXCLUDE_FROM = [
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
const QX20_EXCLUDE = {
  has: (symbol) => {
    const d = todayUTC();
    return QX20_EXCLUDE_BASE.has(symbol) ||
      (d <= QX20_LEGACY_EXCLUDE_UNTIL && QX20_LEGACY_EXCLUDE.has(symbol)) ||
      QX20_EXCLUDE_FROM.some((e) => e.symbol === symbol && d >= e.from);
  },
};
// qDEFI-specific additions (§3): LP/vault shares and staking derivatives whose
// underlying governance token is already a separate member.
const QDEFI_EXTRA_EXCLUDE = new Set([
  'JLP', 'BNSOL', 'MSOL', 'OSETH', 'STKAAVE', 'SENA', 'TBTC', 'CBXRP', 'CRVUSD',
]);

// ------------------------------------------------------------- cap function
/** Iterative proportional cap-and-redistribute — identical in shape to
 *  keeper/update-nav.mjs's applyCap. "Immediate trim" per the rulebook means
 *  this runs once at reconstitution with no drift corridor above the cap,
 *  not that the iteration itself is skipped. */
function applyCap(weights, cap) {
  const w = new Map(weights.map((x) => [x.symbol, x.weight]));
  cap = Math.max(cap, 1 / w.size);
  const capped = new Set();
  for (let i = 0; i < w.size; i++) {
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

// ----------------------------------------------------- rank-buffer membership
/** Same shape as update-nav.mjs's targetMembership, parameterised by the
 *  rulebook's entry/exit ranks and target count. */
function bufferedMembership(ranked, incumbents, entryMaxRank, exitMinRank, targetCount) {
  const rank = new Map(ranked.map((m, i) => [m.symbol, i + 1]));
  let members = incumbents.filter((s) => (rank.get(s) ?? Infinity) <= exitMinRank);
  for (const m of ranked.slice(0, entryMaxRank)) {
    if (!members.includes(m.symbol)) members.push(m.symbol);
  }
  if (members.length > targetCount) {
    members = members.sort((a, b) => rank.get(a) - rank.get(b)).slice(0, targetCount);
  }
  for (const m of ranked) {
    if (members.length >= targetCount) break;
    if (!members.includes(m.symbol)) members.push(m.symbol);
  }
  return members;
}

// =========================================================================
//  qREV — universe, eligibility, ranking, weighting
// =========================================================================
async function buildQrevUniverse(dateStr, markets) {
  const map = JSON.parse(fs.readFileSync(path.join(HERE, 'rulebooks', 'qrev-protocol-map.json'), 'utf8'));
  const marketsBySym = bySymbol(markets);

  // Group adapters by symbol. Rows with sym === '-' carry no ticker in this
  // snapshot of the map and are skipped (known gap — see docs/paper-index.md;
  // it affects Ethereum's, BSC's and a few other chain adapters, not any
  // protocol-token row). "CC" (Canton) is explicitly named in the rulebook as
  // having no liquid token (§12-4) and is dropped for the same reason even
  // though it does carry a symbol in the map.
  const bySym = new Map();
  for (const row of map) {
    if (row.sym === '-' || row.sym === 'CC') continue;
    if (!bySym.has(row.sym)) bySym.set(row.sym, []);
    bySym.get(row.sym).push(row);
  }

  const EXCLUDED_CATS = new Set(['Launchpad', 'Meme', 'Gamified Mining']);
  const protocolSymbols = [];
  const chainSymbols = [];
  for (const [sym, rows] of bySym) {
    if (QX20_EXCLUDE.has(sym)) continue;
    const cats = new Set(rows.map((r) => r.cat));
    const isChainToken = rows.every((r) => r.cat === 'Chain');
    if (isChainToken) {
      chainSymbols.push({ sym, slugs: rows.map((r) => r.slug) });
      continue;
    }
    // A symbol whose only adapters are all excluded categories is dropped
    // entirely; a symbol with a mix (e.g. CAKE: AMM + Prediction + Lottery)
    // keeps ALL its adapter revenue, matching the rulebook's own worked
    // example (§ D4 default: gambling-adapter revenue is summed in).
    const allExcluded = [...cats].every((c) => EXCLUDED_CATS.has(c));
    if (allExcluded) continue;
    protocolSymbols.push({ sym, slugs: rows.filter((r) => !EXCLUDED_CATS.has(r.cat) || cats.size > 1).map((r) => r.slug) });
  }

  async function fetchAggregatedSeries(slugs, dateKey) {
    const merged = new Map(); // day -> value
    let anyOk = false;
    for (const slug of slugs) {
      const series = await fetchDefiLlamaFeesSeries(slug, dateKey);
      if (series == null) continue;
      anyOk = true;
      for (const [ts, v] of series) merged.set(ts, (merged.get(ts) || 0) + (Number(v) || 0));
    }
    return anyOk ? [...merged.entries()].sort((a, b) => a[0] - b[0]) : null;
  }

  const dateKey = dateStr;
  const candidates = [];
  for (const { sym, slugs } of protocolSymbols) {
    const mkt = marketsBySym.get(sym);
    if (!mkt || !mkt.marketCap) continue; // not even priced — cannot evaluate
    const series = await fetchAggregatedSeries(slugs, dateKey);
    if (series == null) continue; // DefiLlama fetch failed for every adapter
    const hr12m = sumWindow(series, dateStr, 365);
    const hr30 = sumWindow(series, dateStr, 30);
    const posMonths = monthsPositive(series, dateStr, 12);
    candidates.push({ sym, mkt, hr12mGross: hr12m, hr30, posMonths, isChain: false, slugs });
  }
  for (const { sym, slugs } of chainSymbols) {
    const mkt = marketsBySym.get(sym);
    if (!mkt || !mkt.marketCap) continue;
    const series = await fetchAggregatedSeries(slugs, dateKey);
    if (series == null) continue;
    const hr12m = sumWindow(series, dateStr, 365); // gross burn/buyback, netted below
    const hr30 = sumWindow(series, dateStr, 30);
    const posMonths = monthsPositive(series, dateStr, 12);
    candidates.push({ sym, mkt, hr12mGross: hr12m, hr30, posMonths, isChain: true, slugs });
  }
  return candidates;
}

async function issuanceValue12m(sym, coingeckoId, priceNow, circulatingNow, dateStr, supplyRegistry, supplyWeekly, cmc = null) {
  const targetPast = daysBefore(dateStr, 365);
  // Census gate (owner 2026-09-22; value-capture.md §8, triens.md §8). A symbol
  // whose registry entry says the control-address census was never finished
  // carries a weekly series that is TOTAL supply with `excluded: 0` — for a
  // fixed-supply-looking token that series is flat, and a flat series measures
  // issuance as zero. It is not a measurement, it is an unfinished one. The
  // rulebook says such a name falls back to the market-data supply series with
  // the fallback disclosed, which is what the research engine does
  // (qquality-backtest.py ONCHAIN_SKIP). Before this date every leg read the
  // registry for these names regardless; see docs/paper-index.md.
  const censusIncomplete = supplyRegistry?.[sym]?.census_status === 'incomplete';
  const weekly = censusIncomplete ? null : supplyWeekly[sym];
  if (weekly && Object.keys(weekly).length) {
    const dates = Object.keys(weekly).sort();
    const earliest = dates[0];
    if (earliest <= targetPast) {
      // nearest weekly date at or before targetPast (within 10 days)
      let best = null;
      for (const d of dates) {
        if (d <= targetPast) best = d;
        else break;
      }
      if (best && Math.abs(Date.parse(best) - Date.parse(targetPast)) <= 10 * DAY) {
        // Both endpoints must come from the same definition. The registry counts
        // voluntary lock-ups as issued; CoinGecko's circulating figure does not, so
        // mixing the two under-states issuance (AERO: registry 1.74B a year ago vs
        // CoinGecko 0.99B today → "zero issuance"). Use the registry's latest week
        // for s1 and only fall through to CoinGecko when the registry has no
        // recent point — then both endpoints come from CoinGecko.
        const latest = dates[dates.length - 1];
        if (Math.abs(Date.parse(dateStr) - Date.parse(latest)) <= 10 * DAY) {
          const s0 = weekly[best].circulating;
          const s1 = weekly[latest].circulating;
          if (s0 != null && s1 != null) {
            return { value: Math.max(0, s1 - s0) * priceNow, source: 'onchain-registry', s0, s1 };
          }
        }
      }
    }
  }
  // A name whose market-data supply is not comparable with a year ago (the
  // token moved to a new contract) has no fallback: stop this index rather than
  // weigh or gate it on a wrong number.
  if (supplyRegistry?.[sym]?.market_data_fallback === false) {
    throw new Error(
      `${sym}: no weekly supply points within 10 days of ${dateStr} or of ${targetPast} (keeper/supply/supply-weekly.json) and its market-data supply cannot be used — reconstitution stopped, no record written; add the points and run again`
    );
  }
  // Fallback — the registry cannot measure this name today (census incomplete,
  // no year of weekly history, or no recent weekly point). Rule of 2026-09-29
  // (owner; value-capture.md §8, triens.md §8, decision draft
  // 2026-09-29-source-reconciliation): measure the circulating-supply increase
  // over the trailing 365 days on BOTH market-data sources and take the LARGER
  // issuance — the conservative side for a pass/fail gate (Triens θ, qREV's
  // chain net-burn test) and for a weight netted by issuance (qREV). Not an
  // average. A source that cannot measure the name is skipped; if the two
  // differ by more than `issuanceDisagreementFraction` of the larger, both are
  // returned so the member row can disclose them.
  //   CoinGecko: circulating_supply now vs market_cap/price on (date - 365d)
  //              from coins/{id}/history (see coinGeckoHistoricalSupply).
  //   CoinMarketCap: circulatingSupply now (data-api listing) vs
  //              circulatingSupply in the historical listing of (date - 365d).
  let gecko = null;
  if (coingeckoId) {
    const s0 = await coinGeckoHistoricalSupply(coingeckoId, targetPast);
    const s1 = circulatingNow;
    if (s0 != null && s1 != null) gecko = { s0, s1 };
  }
  let cmcSupply = null;
  if (cmc) {
    const s1 = Number(cmc.now?.get(sym)?.circulatingSupply);
    const s0 = Number(cmc.past?.get(sym)?.circulatingSupply);
    if (s0 > 0 && s1 > 0) cmcSupply = { s0, s1 };
  }
  const out = reconcileIssuance({
    gecko,
    cmc: cmcSupply,
    price: priceNow,
    censusIncomplete,
    disagreementFraction: cmc?.disagreementFraction ?? 0.05,
  });
  if (out.value == null) return { ...out, s0: null, s1: circulatingNow };
  return out;
}

/** CoinMarketCap supply context for the issuance fallback and the listing-age
 *  rule: today's listing (circulatingSupply, dateAdded) and the historical
 *  listing of (date - 365d). Null when CMC does not answer — then the
 *  fallback reads CoinGecko alone and the listing age reads the proxy alone,
 *  and the run says so; a CMC outage must not stop the qREV/Triens record,
 *  which never depended on CMC before. */
async function loadCmcSupplyContext(dateStr) {
  try {
    const now = await fetchCmcListing(dateStr);
    const past = await fetchCmcHistoricalListing(daysBefore(dateStr, 365));
    return { now, past, disagreementFraction: RULEBOOK.issuance?.issuanceDisagreementFraction ?? 0.05 };
  } catch (e) {
    console.warn(`  CoinMarketCap supply context unavailable (${e.message}) — issuance fallback reads CoinGecko only, listing age reads the proxy only`);
    return null;
  }
}

// reconciledListingAge (the listing-age rule for Triens and qAI, owner
// 2026-09-29) lives in keeper/source-reconciliation.mjs with its tests. The
// proxy is not a listing date: it reads a recent price extreme as youth (on
// 2026-09-22 it put VVV at 295 days against a CMC listing of 2025-01-28, and
// AKE at 73 against 2025-08-19) — which is why qAI moved to CMC's record on
// 9/22. Under the earlier-of rule those two still read from CMC's record.

/** Disclosure for the names whose age reads the listing-succession table: a
 *  field on the evaluated row, and the same names in the line's `sources`. */
const predecessorOf = (coin) => {
  const s = listingSuccession(coin);
  return s ? { listingPredecessor: s.predecessorId } : {};
};
const successionsUsed = (evaluated) => {
  const used = evaluated.filter((e) => e.listingPredecessor).map((e) => [e.symbol, e.listingPredecessor]);
  return used.length ? { listingPredecessors: Object.fromEntries(used) } : {};
};

/**
 * Every candidate in the revenue universe with each eligibility gate
 * evaluated. Shared by the qREV leg and by Triens's Quality sleeve, which
 * screens the SAME universe from the SAME sources (DefiLlama holder revenue,
 * the supply registry with its CoinGecko fallback, CoinGecko market data) —
 * the two differ in what they do with the issuance number, not in how they
 * measure it.
 *
 * `elig` is a rulebook eligibility block. `issuanceGateTheta` is null for
 * qREV, where issuance nets the WEIGHT (value-capture.md §4) and never gates;
 * Triens passes 1, where issuance IS a gate (triens.md §2, owner 2026-09-21).
 * With theta null this function produces exactly the gate set and the
 * `eligible` verdict qREV had before it was factored out.
 *
 * Source reconciliation (owner 2026-09-29, decision draft
 * 2026-09-29-source-reconciliation): the issuance fallback reads both
 * market-data sources and takes the larger (both legs — issuanceValue12m);
 * the listing age follows `elig.listingAgeRule` — 'earlier-of-cmc-and-proxy'
 * for Triens, absent (the ath/atl proxy, value-capture.md §2 / qdefi.md §2)
 * for qREV.
 */
async function evaluateRevenueUniverse(dateStr, markets, elig, { issuanceGateTheta = null } = {}) {
  const supplyRegistry = JSON.parse(fs.readFileSync(path.join(HERE, 'supply', 'registry.json'), 'utf8'));
  const supplyWeeklyRaw = JSON.parse(fs.readFileSync(path.join(HERE, 'supply', 'supply-weekly.json'), 'utf8'));
  const supplyWeekly = {};
  for (const [sym, byDate] of Object.entries(supplyWeeklyRaw)) {
    supplyWeekly[sym] = Object.fromEntries(Object.entries(byDate).map(([d, v]) => [d, { circulating: v.circulating }]));
  }

  const candidates = await buildQrevUniverse(dateStr, markets);
  const cmc = await loadCmcSupplyContext(dateStr);
  const reconcileAge = elig.listingAgeRule === 'earlier-of-cmc-and-proxy';
  const sourceStats = {
    defillamaOk: 0,
    defillamaFail: 0,
    issuanceOnchain: 0,
    issuanceCoingecko: 0,
    issuanceCmc: 0,
    issuanceUnavailable: 0,
    issuanceCensusIncomplete: 0,
    issuanceDisagreement: 0,
    cmc: cmc ? 'ok' : 'unavailable',
    ...(reconcileAge ? { listingFromCmc: 0, listingFromProxy: 0, listingDisagreement: 0 } : {}),
  };

  const evaluated = [];
  for (const c of candidates) {
    sourceStats.defillamaOk++;
    const gate = {};
    gate.mcapOk = c.mkt.marketCap >= elig.minCirculatingMarketCapUSD;
    gate.volOk = (c.mkt.volume24h ?? 0) >= elig.minVolume24hUSD;
    let ageInfo = null;
    let age;
    if (reconcileAge) {
      ageInfo = reconciledListingAge(c.mkt, cmc?.now?.get(c.sym) ?? null, dateStr, elig.listingDisagreementDays ?? 90);
      age = ageInfo.days;
      if (ageInfo.source === 'cmc-date-added') sourceStats.listingFromCmc++;
      else if (ageInfo.source === 'ath-atl-proxy') sourceStats.listingFromProxy++;
      if (ageInfo.listingDisagreement) sourceStats.listingDisagreement++;
    } else {
      age = listingAgeDays(c.mkt, dateStr);
    }
    gate.ageOk = age == null ? false : age >= elig.minListingAgeDays;

    const reg = supplyRegistry[c.sym];
    const issuance = await issuanceValue12m(
      c.sym,
      reg?.coingecko_id || null,
      c.mkt.price,
      c.mkt.circulatingSupply,
      dateStr,
      supplyRegistry,
      supplyWeekly,
      cmc
    );
    if (issuance.source === 'onchain-registry') sourceStats.issuanceOnchain++;
    else if (issuance.source.startsWith('coingecko')) sourceStats.issuanceCoingecko++;
    else if (issuance.source.startsWith('cmc')) sourceStats.issuanceCmc++;
    else sourceStats.issuanceUnavailable++;
    if (issuance.source.endsWith('census-incomplete')) sourceStats.issuanceCensusIncomplete++;
    if (issuance.issuanceDisagreement) sourceStats.issuanceDisagreement++;
    // Protocol tokens: the universe/eligibility TEST is on gross hr1y
    // (rulebook §1 — issuance nets the WEIGHT, not the gate); if issuance is
    // unavailable, net revenue for weighting purposes falls back to gross
    // (a documented bias toward slightly overweighting undmeasured names,
    // flagged via issuanceSource in the record).
    // Chain tokens: the TEST ITSELF is netBurn12m > 0 (rulebook §1), so an
    // unmeasurable issuance must NOT default to "assume zero dilution" —
    // that would silently wave chain tokens into the universe on a data gap
    // instead of a genuine positive net-burn result. Fail the gate instead.
    const netRevenue12m = issuance.value == null ? c.hr12mGross : c.hr12mGross - issuance.value;

    const hr30NetOfMonthlyIssuance = c.isChain && issuance.value != null ? c.hr30 - issuance.value / 12 : c.hr30;
    const effectiveHr12m = c.isChain ? (issuance.value == null ? null : netRevenue12m) : c.hr12mGross;
    gate.hrFloorOk = effectiveHr12m != null && effectiveHr12m >= elig.minHolderRevenueTrailing12mUSD;
    gate.monthsOk = c.posMonths >= elig.minConsecutivePositiveRevenueMonths;
    gate.trapOk =
      effectiveHr12m != null &&
      hr30NetOfMonthlyIssuance >= elig.valueTrapFilter.thresholdFraction * (effectiveHr12m / 12);
    gate.chainNetBurnOk = c.isChain ? effectiveHr12m != null && netRevenue12m > 0 : true;
    gate.chainIssuanceMeasured = c.isChain ? issuance.value != null : true;

    // issuance / holder revenue over the trailing 12 months. A chain token is
    // already net of its own issuance (netBurn12m), so its ratio is 0 once it
    // passes the net-burn test — the same convention as the research engine
    // (qquality-backtest.py eligible(), chains='netburn').
    const issuanceRatio = c.isChain
      ? (gate.chainNetBurnOk ? 0 : Infinity)
      : issuance.value == null || !(c.hr12mGross > 0)
        ? Infinity
        : issuance.value / c.hr12mGross;
    if (issuanceGateTheta != null) {
      // triens.md §2 / D7: the gate, and "issuance unknown" FAILS it —
      // Infinity above covers both the unmeasured case and hr12m <= 0.
      gate.issuanceGateOk = issuanceRatio <= issuanceGateTheta;
    }

    const eligible =
      gate.mcapOk &&
      gate.volOk &&
      gate.ageOk &&
      gate.hrFloorOk &&
      gate.monthsOk &&
      gate.trapOk &&
      gate.chainNetBurnOk &&
      (gate.issuanceGateOk ?? true);
    const phr = effectiveHr12m > 0 ? c.mkt.marketCap / effectiveHr12m : Infinity;

    evaluated.push({
      symbol: c.sym,
      isChain: c.isChain,
      price: c.mkt.price,
      marketCap: c.mkt.marketCap,
      volume24h: c.mkt.volume24h,
      holderRevenue12m: effectiveHr12m == null ? null : Math.round(effectiveHr12m),
      holderRevenue12mGross: Math.round(c.hr12mGross),
      issuance12m: issuance.value == null ? null : Math.round(issuance.value),
      issuanceSource: issuance.source,
      ...(issuance.issuanceDisagreement
        ? { issuanceGecko: Math.round(issuance.issuanceGecko), issuanceCmc: Math.round(issuance.issuanceCmc), issuanceDisagreement: true }
        : {}),
      issuanceRatio: Number.isFinite(issuanceRatio) ? Math.round(issuanceRatio * 100) / 100 : null,
      netRevenue12m: Math.round(netRevenue12m),
      phr: Number.isFinite(phr) ? Math.round(phr * 10) / 10 : null,
      posMonths: c.posMonths,
      listingAgeDays: age == null ? null : Math.round(age),
      ...predecessorOf(c.mkt),
      ...(ageInfo ? { listingSource: ageInfo.source } : {}),
      ...(ageInfo?.listingDisagreement
        ? { listingDateCmc: ageInfo.listingDateCmc, listingDateGecko: ageInfo.listingDateGecko, listingDisagreement: true }
        : {}),
      gate,
      eligible,
    });
  }
  return { evaluated, sourceStats: { ...sourceStats, ...successionsUsed(evaluated) } };
}

/** qREV's rank: cheapest P/HR first. `phr` is null when trailing holder
 *  revenue is not positive (only a name on exit-hysteresis grace can be ranked
 *  with one — every eligible name clears the revenue floor); it ranks last,
 *  as P/HR = infinity, the research engine's convention
 *  (qquality-backtest.py eligible(): phr = mcap / hr1y if hr1y > 0 else inf). */
function byPhrAscending(a, b) {
  const x = a.phr ?? Infinity;
  const y = b.phr ?? Infinity;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The Quality sleeve's rank: largest net revenue first. */
function byNetRevenueDescending(a, b) {
  return (b.netRevenue12m ?? 0) - (a.netRevenue12m ?? 0);
}

/**
 * Rank buffer + exit hysteresis at a hard seat count, shared by qREV and the
 * Quality sleeve. The two differ only in `rank` (qREV: P/HR ascending;
 * Quality: net revenue descending) — the seat mechanics are the same rule,
 * written once, and they are the research engine's, step for step
 * (docs/research/qrev/qrev-backtest.py run(), the `grace` block;
 * docs/research/qquality/qquality-backtest.py run(), the same block):
 *
 *  1. Standing. An incumbent ranked within exitMinRank among this run's
 *     eligible names is in good standing (any notice clears). Otherwise it
 *     exits if it was already on notice (second consecutive failure), and is
 *     given one grace quarter if it was not.
 *  2. Grace names re-enter the ranked set at their OWN rank, not on top of it
 *     (the engines' eligible(..., force=grace): every gate is waived for them,
 *     the ranking metric is not). A grace name that cannot be ranked at all —
 *     no row or no market cap this run, or a chain token whose issuance is
 *     unmeasured (the engines drop a chain without an issuance figure even
 *     when forced) — exits.
 *  3. Seats. Keep every incumbent ranked within exitMinRank on that combined
 *     ranking, plus every grace name; add every outsider ranked within
 *     entryMaxRank; if those claimants are more than targetCount, the
 *     worst-ranked lose their seats (grace names included — they occupy
 *     seats, they do not sit on top of N); fill any remaining seats by best
 *     rank. A grace name is a claimant like an incumbent in good standing:
 *     with fewer claimants than seats it keeps its seat even when an
 *     outsider beyond entryMaxRank ranks above it.
 *
 * Until 2026-09-29 grace names were added after the seats were filled, so a
 * full universe plus one grace name made targetCount + 1 members (M14: qREV
 * 16 against N = 15 in the 2026-10-01 rehearsal). Below targetCount the two
 * are the same: every rankable name is seated either way, in the same order.
 * Output order: seated non-grace names as the buffer seats them (incumbents,
 * then newcomers by rank), then the grace names — the order this function
 * has always returned.
 */
function resolveMembership({ evaluated, incumbents, onNotice, ranking, rank, shortRule }) {
  const N = ranking.targetCount;
  const { entryMaxRank, exitMinRank } = ranking.rankBuffer;
  const rowOf = new Map();
  for (const e of evaluated) if (!rowOf.has(e.symbol)) rowOf.set(e.symbol, e); // first row per symbol, as evaluated.find() did
  const eligibleRanked = evaluated.filter((e) => e.eligible).sort(rank);
  const eligibleRank = new Map(eligibleRanked.map((e, i) => [e.symbol, i + 1]));

  // 1. Standing, on the eligible ranking alone.
  const grace = new Set();
  for (const sym of incumbents) {
    if ((eligibleRank.get(sym) ?? Infinity) <= exitMinRank) continue; // good standing, notice clears
    if (onNotice.has(sym)) {
      console.log(`  ${sym}: exits (failed a second consecutive quarter — hysteresis exhausted)`);
      continue;
    }
    const row = rowOf.get(sym);
    if (!row || !(row.marketCap > 0)) {
      console.log(`  ${sym}: exits (no data at all this quarter — cannot extend hysteresis without a price)`);
      continue;
    }
    if (row.isChain && row.issuance12m == null) {
      console.log(`  ${sym}: exits (chain token with unmeasured issuance cannot be ranked — no hysteresis without a rank)`);
      continue;
    }
    grace.add(sym);
  }

  // 2. Grace names back into the ranking at their own rank.
  const ranked = grace.size ? evaluated.filter((e) => e.eligible || grace.has(e.symbol)).sort(rank) : eligibleRanked;
  const rk = new Map(ranked.map((e, i) => [e.symbol, i + 1]));
  const rankOf = (sym) => rk.get(sym) ?? Infinity;

  // 3. Seats: buffer, hard N by rank, fill.
  let seated = incumbents.filter((sym) => rankOf(sym) <= exitMinRank || grace.has(sym));
  for (const e of ranked) {
    if (rankOf(e.symbol) <= entryMaxRank && !seated.includes(e.symbol)) seated.push(e.symbol);
  }
  if (seated.length > N) {
    const byRank = [...seated].sort((a, b) => rankOf(a) - rankOf(b));
    for (const sym of byRank.slice(N)) {
      const who = grace.has(sym) ? 'exits — on grace this quarter' : incumbents.includes(sym) ? 'exits — incumbent' : 'not admitted — newcomer';
      console.log(`  ${sym}: ${who}, ranked ${rankOf(sym)} of ${ranked.length} with ${N} seats (cut at the seat limit)`);
    }
    seated = byRank.slice(0, N);
  }
  for (const e of ranked) {
    if (seated.length >= N) break;
    if (!seated.includes(e.symbol)) seated.push(e.symbol);
  }

  const nextOnNotice = new Set();
  for (const sym of incumbents) {
    if (!grace.has(sym) || !seated.includes(sym)) continue;
    console.log(`  ${sym}: kept on hysteresis notice (failed a gate or rank buffer this quarter; one more quarter — seated at rank ${rankOf(sym)})`);
    nextOnNotice.add(sym);
  }
  const finalMembers = new Set([...seated.filter((sym) => !grace.has(sym)), ...nextOnNotice]);
  const unseated = ranked.filter((e) => e.eligible && !finalMembers.has(e.symbol));
  if (grace.size && unseated.length) {
    console.log(
      `  seats: ${finalMembers.size}/${N}, ${nextOnNotice.size} held on grace; eligible without a seat: ` +
        unseated.map((e) => `${e.symbol} (rank ${rankOf(e.symbol)} of ${ranked.length})`).join(', ')
    );
  }
  if (finalMembers.size < N) {
    console.log(
      `  universe short: ${finalMembers.size} member(s) vs target ${N} ` +
        `(${eligibleRanked.length} eligible this run) — ${shortRule}`
    );
  }

  const memberRows = [...finalMembers].map((sym) => rowOf.get(sym));
  return { memberRows, finalMembers, nextOnNotice, eligibleCount: eligibleRanked.length };
}

async function computeQrevMembers(dateStr, markets, incumbents, onNotice) {
  const rb = RULEBOOK;
  const ranking = rankingFor(rb, dateStr); // targetCount / rank buffer as they stand on dateStr (dated decisions in ranking.scheduled)
  console.log(
    `  ranking parameters for ${dateStr}: targetCount ${ranking.targetCount}, rank buffer enter ≤ ${ranking.rankBuffer.entryMaxRank} / exit > ${ranking.rankBuffer.exitMinRank}` +
      (ranking.appliedSchedule ? ` (scheduled change ${ranking.appliedSchedule.decision ?? ''} effective ${ranking.appliedSchedule.effectiveFrom})` : ' (base rulebook values)')
  );

  const { evaluated, sourceStats } = await evaluateRevenueUniverse(dateStr, markets, rb.eligibility);
  const { memberRows, finalMembers, nextOnNotice, eligibleCount } = resolveMembership({
    evaluated,
    incumbents,
    onNotice,
    ranking,
    rank: byPhrAscending, // cheapest P/HR first
    shortRule: 'rulebook §12 applies, held as-is',
  });

  printRevenueLedger('  --- qREV eligibility ledger (all candidates considered) ---', evaluated, finalMembers, (a, b) => (a.phr ?? Infinity) - (b.phr ?? Infinity));
  return { memberRows, evaluated, nextOnNotice, sourceStats, eligibleCount };
}

/** Full pass/fail ledger for every candidate considered — this is what makes
 *  "why isn't X in the basket" answerable with numbers instead of asserted. */
function printRevenueLedger(header, evaluated, finalMembers, sortFn, extra = () => '') {
  console.log(header);
  const rows = [...evaluated].sort(sortFn);
  for (const e of rows) {
    const g = e.gate;
    const failed = Object.entries(g)
      .filter(([, ok]) => !ok)
      .map(([k]) => k);
    const tag = finalMembers.has(e.symbol) ? 'IN ' : failed.length ? 'OUT' : 'buf'; // buf = eligible but not selected by rank buffer
    console.log(
      `  [${tag}] ${e.symbol.padEnd(7)} ${e.isChain ? 'chain' : 'proto'} mcap=${Math.round(e.marketCap ?? 0)} ` +
        `hr12m=${e.holderRevenue12m ?? '—'} hrGross=${e.holderRevenue12mGross} phr=${e.phr ?? '—'} ` +
        `months=${e.posMonths} age=${e.listingAgeDays ?? '—'}d${e.listingSource ? `(${e.listingSource})` : ''}` +
        (e.listingDisagreement ? `[cmc ${e.listingDateCmc} vs gecko ${e.listingDateGecko}]` : '') +
        ` issuance=${e.issuance12m ?? '—'}(${e.issuanceSource})` +
        (e.issuanceDisagreement ? `[gecko ${e.issuanceGecko} vs cmc ${e.issuanceCmc}]` : '') +
        extra(e) +
        (failed.length ? `  FAILED: ${failed.join(',')}` : '')
    );
  }
}

// =========================================================================
//  qDEFI — universe, eligibility, ranking, weighting
// =========================================================================
const QDEFI_TOKEN_MAP = JSON.parse(fs.readFileSync(path.join(HERE, 'rulebooks', 'qdefi-token-map.json'), 'utf8'));

async function computeQdefiMembers(dateStr, markets, incumbents) {
  const rb = RULEBOOK;
  const dateKey = dateStr;
  const categoryRows = await fetchCoinGeckoCategory('decentralized-finance-defi', dateKey);
  const protocols = await fetchDefiLlamaProtocols(dateKey);
  const chains = await fetchDefiLlamaChains(dateKey);
  const chainTokenSymbols = new Set(chains.map((c) => (c.tokenSymbol || '').toUpperCase()).filter(Boolean));

  const llamaByGecko = new Map();
  const llamaBySymbol = new Map();
  for (const p of protocols) {
    if (p.gecko_id) {
      if (!llamaByGecko.has(p.gecko_id)) llamaByGecko.set(p.gecko_id, []);
      llamaByGecko.get(p.gecko_id).push(p);
    }
    const sym = (p.symbol || '').toUpperCase();
    if (sym && sym !== '-') {
      if (!llamaBySymbol.has(sym)) llamaBySymbol.set(sym, []);
      llamaBySymbol.get(sym).push(p);
    }
  }
  const DEFI_FAMILY = new Set(rb.universe.defiFamilyCategories);

  const evaluated = [];
  const seen = new Set();
  for (const coin of categoryRows) {
    if (seen.has(coin.symbol)) continue; // keep the highest-cap listing per symbol
    seen.add(coin.symbol);
    if (QX20_EXCLUDE.has(coin.symbol) || QDEFI_EXTRA_EXCLUDE.has(coin.symbol)) continue;
    const mapEntry = QDEFI_TOKEN_MAP[coin.symbol] && typeof QDEFI_TOKEN_MAP[coin.symbol] === 'object' ? QDEFI_TOKEN_MAP[coin.symbol] : null;
    if (mapEntry?.exclude) continue; // manual map (§3): e.g. PUMP — launchpad, symbol collision must not decide
    // §1: chains are out, oracles stay in — unless the manual map says the token's
    // primary adapter is a DeFi protocol (HYPE: perps/spot DEX first, L1 second).
    if (chainTokenSymbols.has(coin.symbol) && !mapEntry?.chainListingIgnored) continue;

    let matches = llamaByGecko.get(coin.id) || llamaBySymbol.get(coin.symbol) || [];
    if (mapEntry?.primaryProtocol) {
      const primary = protocols.filter((p) => p.slug === mapEntry.primaryProtocol || p.parentProtocol === `parent#${mapEntry.primaryProtocol}`);
      if (primary.length) matches = primary;
      if (mapEntry.category) matches = [{ ...(matches[0] || {}), category: mapEntry.category }, ...matches];
    }
    // Oracles (LINK, PYTH, ...) are explicitly INCLUDED per rulebook §1 ("오
    // 라클은 포함") even though DefiLlama's own category label for them
    // ("Oracle", or in LINK's case "Services"/"Requests Oracle") is not in
    // the DeFi-family allowlist above — the allowlist governs everything
    // else, but this is a named, closed policy override, not an open
    // decision, so it is applied unconditionally here.
    const isOracle = matches.some((p) => /oracle/i.test(p.category || ''));
    const isDefiFamily = isOracle || matches.some((p) => DEFI_FAMILY.has(p.category));
    if (!isDefiFamily) continue;

    const gate = {};
    gate.mcapOk = (coin.marketCap ?? 0) >= rb.eligibility.minCirculatingMarketCapUSD;
    gate.volOk = (coin.volume24h ?? 0) >= rb.eligibility.minVolume24hUSD;
    const age = listingAgeDays(coin, dateStr);
    gate.ageOk = age == null ? false : age >= rb.eligibility.minListingAgeDays;
    const eligible = gate.mcapOk && gate.volOk && gate.ageOk;

    evaluated.push({
      symbol: coin.symbol,
      price: coin.price,
      marketCap: coin.marketCap,
      volume24h: coin.volume24h,
      listingAgeDays: age == null ? null : Math.round(age),
      ...predecessorOf(coin),
      category: matches.find((p) => DEFI_FAMILY.has(p.category) || /oracle/i.test(p.category || ''))?.category ?? null,
      gate,
      eligible,
    });
  }

  const eligibleRanked = evaluated.filter((e) => e.eligible).sort((a, b) => b.marketCap - a.marketCap);
  const ranking = rankingFor(rb, dateStr); // same dated-parameter resolution as qREV; qDEFI has no scheduled entry today
  const kept = bufferedMembership(
    eligibleRanked.map((e) => ({ symbol: e.symbol })),
    incumbents,
    ranking.rankBuffer.entryMaxRank,
    ranking.rankBuffer.exitMinRank,
    ranking.targetCount
  );
  // No hysteresis for qDEFI (rulebook: exitHysteresis.enabled = false).
  const memberRows = kept.map((sym) => evaluated.find((e) => e.symbol === sym)).filter(Boolean);
  printQdefiLedger(evaluated, new Set(kept));
  return { memberRows, evaluated, sourceStats: { categoryRows: categoryRows.length, protocols: protocols.length, ...successionsUsed(evaluated) }, eligibleCount: eligibleRanked.length };
}

function printQdefiLedger(evaluated, finalMembers) {
  console.log('  --- qDEFI eligibility ledger (all category candidates considered) ---');
  const rows = [...evaluated].sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0));
  for (const e of rows) {
    const failed = Object.entries(e.gate)
      .filter(([, ok]) => !ok)
      .map(([k]) => k);
    const tag = finalMembers.has(e.symbol) ? 'IN ' : failed.length ? 'OUT' : 'buf';
    console.log(
      `  [${tag}] ${e.symbol.padEnd(7)} cat=${e.category ?? '—'} mcap=${Math.round(e.marketCap ?? 0)} ` +
        `vol24h=${Math.round(e.volume24h ?? 0)} age=${e.listingAgeDays ?? '—'}d` +
        (failed.length ? `  FAILED: ${failed.join(',')}` : '')
    );
  }
}


// =========================================================================
//  qAI — universe, eligibility, ranking, weighting
// =========================================================================
const QAI_EXCLUSIONS = JSON.parse(fs.readFileSync(path.join(HERE, 'rulebooks', 'qai-exclusions.json'), 'utf8'));
/** Cash rides inside `units` as one more position priced at a constant 1.0,
 *  so the tolerance test and the daily mark treat it exactly like a name —
 *  the same shape the research engine used (`__CASH__` in its unit book). */
const CASH_SYM = '__CASH__';

/** CoinMarketCap tags, live, from the PUBLIC data-api listing endpoint —
 *  unauthenticated, the same endpoint family `docs/research/ai/fetch-cmc-weekly.py`
 *  used for its weekly snapshots (that one takes `listings/historical?date=`;
 *  this one is the "latest" sibling, because a daily keeper needs today's
 *  tags and a historical snapshot for today does not exist yet at 00:25 UTC).
 *  There is no CMC_API_KEY secret in this repository and this call needs none.
 *
 *  Top 1000 by market cap. The eligibility floor is $150M and CMC rank 1000
 *  sat near $9M when this was written, so the cut is far below anything that
 *  can pass — but the count is logged every run so a shrinking window is
 *  visible before it bites.
 *
 *  It returns three things per symbol: the tags, the listing's own
 *  `dateAdded` (this leg's listing date — see qaiListingAge) and CMC's market
 *  cap, which is recorded beside CoinGecko's so a disagreement between the
 *  two is visible in the record rather than only in whichever screen someone
 *  happens to open. CMC's cap never gates anything.
 *
 *  FAILURE MODE (rulebook §8): no fallback. If this throws, the run throws,
 *  no record is written for the day, and a missing day is never backfilled —
 *  which is what "membership is frozen" means for a source that decides
 *  membership. Two quarters of that is a §12 condition for the owner. */
async function fetchCmcListing(dateKey) {
  // v2: rows also carry circulatingSupply (issuance fallback, 2026-09-29); a
  // same-day cache written by the older code would lack it.
  const key = `cmc-listing-v2-${dateKey}.json`;
  const cached = cacheGet(key, DAY);
  if (cached) return new Map(Object.entries(cached));
  const url =
    'https://api.coinmarketcap.com/data-api/v3/cryptocurrency/listing' +
    '?start=1&limit=1000&sortBy=market_cap&sortType=desc&convert=USD&cryptoType=all&tagType=all&audited=false';
  const raw = await fetchJSON(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  const list = raw?.data?.cryptoCurrencyList;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('CoinMarketCap listing returned no rows — membership source down (qai.md §8)');
  }
  const out = {};
  for (const c of list) {
    const sym = String(c.symbol || '').toUpperCase();
    if (!sym || out[sym]) continue; // highest-cap listing per symbol wins, as on the CoinGecko side
    out[sym] = {
      tags: c.tags || [],
      // The listing RECORD's own date — the day the asset was first listed —
      // not an inference from where its high or low happens to sit.
      dateAdded: typeof c.dateAdded === 'string' ? c.dateAdded.slice(0, 10) : null,
      marketCap: c.quotes?.[0]?.marketCap ?? null,
      circulatingSupply: Number.isFinite(c.circulatingSupply) ? c.circulatingSupply : null,
    };
  }
  cacheSet(key, out);
  return new Map(Object.entries(out));
}

/** CoinMarketCap's historical listing for one date (top 1000 on that day) —
 *  the same public endpoint the research used for its weekly snapshots
 *  (site repo docs/research/qrev/fetch-cmc.py). Only circulatingSupply and
 *  dateAdded are kept. A past date never changes, so it is cached for good. */
async function fetchCmcHistoricalListing(dateStr) {
  const key = `cmc-listing-historical-${dateStr}.json`;
  const cached = cacheGet(key, FOREVER);
  if (cached) return new Map(Object.entries(cached));
  const out = {};
  for (const start of [1, 501]) {
    const url =
      'https://api.coinmarketcap.com/data-api/v3/cryptocurrency/listings/historical' +
      `?date=${dateStr}&limit=500&start=${start}&convertId=2781`;
    const raw = await fetchJSON(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
    const list = raw?.data;
    if (!Array.isArray(list) || list.length === 0) throw new Error(`CoinMarketCap historical listing ${dateStr} returned no rows`);
    for (const c of list) {
      const sym = String(c.symbol || '').toUpperCase();
      if (!sym || out[sym]) continue; // highest-cap listing per symbol wins
      out[sym] = {
        circulatingSupply: Number.isFinite(c.circulatingSupply) ? c.circulatingSupply : null,
        dateAdded: typeof c.dateAdded === 'string' ? c.dateAdded.slice(0, 10) : null,
      };
    }
  }
  cacheSet(key, out);
  return new Map(Object.entries(out));
}

/** Listing age for qAI only (owner 2026-09-22, closing qai.md appendix B D5).
 *  The house convention elsewhere in this file is the earlier of a name's ath
 *  and atl date, which is a PROXY and fails for any name whose all-time high
 *  or low is recent: measured on 2026-09-22 it read VVV at 295 days against a
 *  listing of 2025-01-28, and AKE at 73 against 2025-08-19. CoinMarketCap's
 *  `dateAdded` is the listing record itself, so this leg uses it and falls
 *  back to the proxy only when it is missing. The member row carries
 *  `listingSource` so which one was used is never a guess. The other legs are
 *  deliberately untouched — changing their age rule would change their
 *  baskets, and that is a different decision. */
function qaiListingAge(coin, cmcRow, dateStr) {
  const added = cmcRow?.dateAdded;
  if (added && /^\d{4}-\d{2}-\d{2}$/.test(added)) {
    const days = (Date.parse(dateStr + 'T00:00:00Z') - Date.parse(added + 'T00:00:00Z')) / 86_400_000;
    if (Number.isFinite(days)) return { days, source: 'cmc-date-added' };
  }
  const proxy = listingAgeDays(coin, dateStr);
  return { days: proxy, source: proxy == null ? 'unavailable' : 'ath-atl-proxy' };
}

/** Tag-priority bucket, used ONLY for a symbol the disclosure table does not
 *  cover. Same ladder as docs/research/ai/ai-backtest.py's classify_bucket.
 *
 *  NOTE (open, flagged for the owner): qai.md §8's fallback row and appendix B
 *  D6 say a name missing from the bucket table is HELD BACK from inclusion,
 *  while §1 and the owner's 2026-09-22 decision say the bucket is a disclosure
 *  column and "never a rule". Those two cannot both hold. This keeper follows
 *  §1 — the bucket never gates — and stamps `bucketSource: "tag-fallback"` on
 *  the row so the table's coverage gap is visible in the record instead of
 *  silently removing names. If the owner closes D6 the other way, this
 *  function becomes an exclusion. */
function qaiBucketFallback(tags) {
  const t = new Set(tags);
  const any = (...xs) => xs.some((x) => t.has(x));
  if (any('analytics', 'data-availability', 'storage', 'filesharing', 'indexing', 'enterprise-solutions')) return 'C';
  if (any('depin', 'distributed-computing', 'iot', 'zero-knowledge-proofs', 'privacy', 'privacy-blockchain')) return 'A';
  if (any('ai-agents', 'ai-agent-launchpad', 'defai', 'layer-1', 'platform', 'smart-contracts', 'interoperability', 'oracles', 'account-abstraction')) return 'B';
  return 'D';
}

/** The disclosure trio for one symbol: bucket (A/B/C/D), origin chain and
 *  whether it could be held on GIWA. All three are informational — the owner's
 *  2026-09-22 decision put the paper index on the FULL universe, non-EVM names
 *  included, and made holdability a column rather than a screen. */
function qaiDisclosure(sym, tags) {
  const row = RULEBOOK.disclosure?.table?.[sym];
  if (row) return { bucket: row.bucket, bucketSource: 'table', originChain: row.originChain, holdableOnGiwa: row.holdableOnGiwa };
  return { bucket: qaiBucketFallback(tags), bucketSource: 'tag-fallback', originChain: '미확인', holdableOnGiwa: '미확인' };
}

/** §3 structural exclusions, read from keeper/rulebooks/qai-exclusions.json. */
function qaiExcludedReason(sym, tags) {
  const t = new Set(tags);
  for (const [name, rule] of Object.entries(QAI_EXCLUSIONS.tagRules || {})) {
    const hit = (rule.cmcTags || []).find((x) => t.has(x));
    if (hit) return `${name}:${hit}`;
  }
  for (const [name, rule] of Object.entries(QAI_EXCLUSIONS.namedSymbols || {})) {
    if (rule.symbolPattern) {
      if (new RegExp(rule.symbolPattern).test(sym)) return `named:${name}`;
    } else if (name === sym) {
      return `named:${name}`;
    }
  }
  return null;
}

/**
 * Both sources, intersected, on the run day.
 *
 * CoinGecko side: the union of the `artificial-intelligence` and `ai-agents`
 * categories, which also carries this leg's price / market cap / volume /
 * ath-atl rows (the top-500 markets pull does not reach far enough down —
 * several eligible AI names sit outside the top 500 by market cap).
 * CoinMarketCap side: tags only. A name must appear on both.
 */
async function computeQaiMembers(dateStr, incumbents) {
  const rb = RULEBOOK;
  const cgRows = [];
  for (const cat of rb.universe.coingeckoCategories) {
    cgRows.push(...(await fetchCoinGeckoCategory(cat, dateStr)));
  }
  const cmcRows = await fetchCmcListing(dateStr);
  console.log(`  sources: CoinGecko AI categories ${cgRows.length} rows (${rb.universe.coingeckoCategories.join(' + ')}), CoinMarketCap listings ${cmcRows.size}`);

  const AI_TAGS = new Set(rb.universe.cmcAiTags);
  const chainTag = rb.universe.chainRule.tag;
  const chainException = new Set(rb.universe.chainRule.exceptionTags);
  const chainRuleActive = !rb.universe.chainRule.effectiveUntil || dateStr <= rb.universe.chainRule.effectiveUntil;
  if (!chainRuleActive) console.log(`  chain rule: not applied — amended out from 2026-10-01 (effectiveUntil ${rb.universe.chainRule.effectiveUntil})`);

  const evaluated = [];
  const seen = new Set();
  const chainDropped = [];
  for (const coin of cgRows) {
    if (seen.has(coin.symbol)) continue; // highest-cap listing per symbol
    seen.add(coin.symbol);
    if (QX20_EXCLUDE.has(coin.symbol)) continue;

    const cmcRow = cmcRows.get(coin.symbol);
    if (!cmcRow) continue; // not in CMC's top 1000 at all — the intersection cannot be satisfied
    const tags = cmcRow.tags;
    const matched = [...AI_TAGS].filter((t) => tags.includes(t));
    if (matched.length === 0) continue; // CoinGecko says AI, CoinMarketCap does not — out (§1)

    const excl = qaiExcludedReason(coin.symbol, tags);
    if (excl) continue;

    // §1 general-purpose chain rule: layer-1 is out unless the chain itself is
    // the AI product (generative-ai / ai-agents). ai-big-data alone never counts.
    // Amended 2026-09-22 (decision 2026-09-22-qai-chain-rule-amendment): the rule
    // applies only while the run date is <= chainRule.effectiveUntil (2026-09-30);
    // from the 2026-10-01 reconstitution a chain token is admitted like any other.
    if (chainRuleActive && tags.includes(chainTag) && !tags.some((t) => chainException.has(t))) {
      chainDropped.push({ symbol: coin.symbol, marketCap: coin.marketCap, tags: matched });
      continue;
    }

    const gate = {};
    // The gate is on CoinGecko's market cap — the house source — and stays
    // there even when CMC's number disagrees. The disagreement is RECORDED,
    // not acted on: it is an open item in the rulebook, not a second gate.
    gate.mcapOk = (coin.marketCap ?? 0) >= rb.eligibility.minCirculatingMarketCapUSD;
    gate.volOk = (coin.volume24h ?? 0) >= rb.eligibility.minVolume24hUSD;
    // Listing age: from 2026-09-29 (rulebook eligibility.listingAgeRule) the
    // earlier of CMC's dateAdded and the ath/atl proxy; before, CMC's date with
    // the proxy only as a fallback (qaiListingAge).
    const age =
      rb.eligibility.listingAgeRule === 'earlier-of-cmc-and-proxy'
        ? reconciledListingAge(coin, cmcRow, dateStr, rb.eligibility.listingDisagreementDays ?? 90)
        : qaiListingAge(coin, cmcRow, dateStr);
    gate.ageOk = age.days == null ? false : age.days >= rb.eligibility.minListingAgeDays;
    const eligible = gate.mcapOk && gate.volOk && gate.ageOk;

    const cgCap = coin.marketCap ?? null;
    const cmcCap = cmcRow.marketCap ?? null;
    const ratio = cgCap > 0 && cmcCap > 0 ? Math.max(cgCap / cmcCap, cmcCap / cgCap) : null;

    evaluated.push({
      symbol: coin.symbol,
      price: coin.price,
      marketCap: cgCap,
      marketCapCmc: cmcCap,
      capDisagreement: ratio != null && ratio >= rb.eligibility.capDisagreementRatio,
      volume24h: coin.volume24h,
      listingAgeDays: age.days == null ? null : Math.round(age.days),
      listingSource: age.source,
      ...predecessorOf(coin),
      ...(age.listingDisagreement
        ? { listingDateCmc: age.listingDateCmc, listingDateGecko: age.listingDateGecko, listingDisagreement: true }
        : {}),
      tagsMatched: matched,
      ...qaiDisclosure(coin.symbol, tags),
      gate,
      eligible,
    });
  }

  const eligibleRanked = evaluated.filter((e) => e.eligible).sort((a, b) => b.marketCap - a.marketCap);
  const ranking = rankingFor(rb, dateStr);
  const kept = bufferedMembership(
    eligibleRanked.map((e) => ({ symbol: e.symbol })),
    incumbents.filter((s) => s !== CASH_SYM),
    ranking.rankBuffer.entryMaxRank,
    ranking.rankBuffer.exitMinRank,
    ranking.targetCount
  );
  const memberRows = kept.map((sym) => evaluated.find((e) => e.symbol === sym)).filter(Boolean);
  printQaiLedger(evaluated, new Set(kept), chainDropped);
  const emptySeats = Math.max(0, ranking.targetCount - memberRows.length);
  if (eligibleRanked.length < 5) {
    console.log(`  §12-1 WATCH: only ${eligibleRanked.length} eligible name(s) this reconstitution (floor 5) — recorded as-is, cash holds the rest.`);
  }
  return {
    memberRows,
    evaluated,
    eligibleCount: eligibleRanked.length,
    emptySeats,
    sourceStats: { coingeckoAiCategoryRows: cgRows.length, cmcListings: cmcRows.size, evaluated: evaluated.length, eligible: eligibleRanked.length, ...successionsUsed(evaluated) },
  };
}

function printQaiLedger(evaluated, finalMembers, chainDropped) {
  console.log('  --- qAI eligibility ledger (every name both sources call AI) ---');
  const rows = [...evaluated].sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0));
  for (const e of rows) {
    const failed = Object.entries(e.gate).filter(([, ok]) => !ok).map(([k]) => k);
    const tag = finalMembers.has(e.symbol) ? 'IN ' : failed.length ? 'OUT' : 'buf';
    console.log(
      `  [${tag}] ${e.symbol.padEnd(9)} mcap=${Math.round(e.marketCap ?? 0)}${e.capDisagreement ? `/cmc=${Math.round(e.marketCapCmc ?? 0)}!` : ''} vol24h=${Math.round(e.volume24h ?? 0)} ` +
        `age=${e.listingAgeDays ?? '—'}d(${e.listingSource}) bucket=${e.bucket}(${e.bucketSource}) chain=${e.originChain} giwa=${e.holdableOnGiwa} ` +
        `tags=${e.tagsMatched.join('+')}` +
        (failed.length ? `  FAILED: ${failed.join(',')}` : '')
    );
  }
  console.log('  --- dropped by the general-purpose chain rule (§1: layer-1 without generative-ai/ai-agents) ---');
  for (const c of [...chainDropped].sort((a, b) => (b.marketCap ?? 0) - (a.marketCap ?? 0))) {
    console.log(`  [CHAIN] ${c.symbol.padEnd(9)} mcap=${Math.round(c.marketCap ?? 0)} aiTags=${c.tags.join('+')} + layer-1`);
  }
}

/** Market-cap weighting with a HARD 35% cap (qai.md §4/§5). Unlike applyCap
 *  above — which raises the cap to 1/n so the weights always sum to 1 — this
 *  one leaves a residue it cannot redistribute unallocated, and the caller
 *  holds that residue as cash. Same algorithm as the research engine's
 *  cap_weights (docs/research/ai/ai-backtest.py). */
function weightQai(memberRows, cap = RULEBOOK.weighting.cap.maxWeight) {
  const total = memberRows.reduce((s, m) => s + (m.marketCap || 0), 0);
  if (total <= 0) return [];
  const w = new Map(memberRows.map((m) => [m.symbol, (m.marketCap || 0) / total]));
  const capped = new Set();
  for (let i = 0; i <= w.size; i++) {
    let excess = 0;
    for (const [s, v] of w) {
      if (!capped.has(s) && v > cap) {
        excess += v - cap;
        w.set(s, cap);
        capped.add(s);
      }
    }
    if (excess <= 1e-12) break;
    const uncapped = [...w].reduce((t, [s, v]) => (capped.has(s) ? t : t + v), 0);
    if (uncapped <= 0) break; // nowhere to put it — it becomes cash
    for (const [s, v] of w) if (!capped.has(s)) w.set(s, v + (v / uncapped) * excess);
  }
  return memberRows.map((m) => ({ symbol: m.symbol, weight: w.get(m.symbol) }));
}

// =========================================================================
//  Weighting
// =========================================================================
/** Net-revenue weighting with a floor and an iterative cap. qREV weights its
 *  whole basket this way (value-capture.md §4); Triens weights its Quality
 *  SLEEVE this way (triens.md §4-§5, same floor, same cap, cap measured
 *  inside the sleeve) — one function, called with the cap that applies. */
function weightQrev(memberRows, floorFraction, cap = RULEBOOK.weighting.cap.maxWeight) {
  const positiveSum = memberRows.reduce((s, m) => s + Math.max(0, m.netRevenue12m ?? 0), 0);
  let base;
  if (positiveSum <= 0) {
    // §4 fallback: all-negative quarter -> weight by gross trailing revenue.
    console.log('  all members net-revenue-negative this quarter — falling back to gross-revenue weighting (§4)');
    const grossSum = memberRows.reduce((s, m) => s + Math.max(0, m.holderRevenue12m ?? 0), 0) || 1;
    base = memberRows.map((m) => ({ symbol: m.symbol, weight: Math.max(0, m.holderRevenue12m ?? 0) / grossSum }));
  } else {
    const floor = floorFraction * positiveSum;
    const adj = memberRows.map((m) => ({ symbol: m.symbol, raw: Math.max(m.netRevenue12m ?? 0, floor) }));
    const total = adj.reduce((s, x) => s + x.raw, 0) || 1;
    base = adj.map((x) => ({ symbol: x.symbol, weight: x.raw / total }));
  }
  return applyCap(base, cap);
}

function weightQdefi(memberRows) {
  const total = memberRows.reduce((s, m) => s + (m.marketCap || 0), 0) || 1;
  const base = memberRows.map((m) => ({ symbol: m.symbol, weight: (m.marketCap || 0) / total }));
  return applyCap(base, RULEBOOK.weighting.cap.maxWeight);
}

// =========================================================================
//  Tolerance / no-trade logic at reconstitution
// =========================================================================
/** Compares each target weight to its drifted (mark-to-market) weight from
 *  the existing unit book, and only trades a name if the gap is >= the
 *  tolerance OR the drifted weight is above the cap (which is always cut,
 *  regardless of tolerance). Returns the new unit map.
 *
 *  `portfolioValue` is the book the DRIFTED weights are measured against;
 *  `targetValue` is the book a traded name is sized into. They are the same
 *  number for qREV and qDEFI (one book). They differ for a Triens Quality
 *  sleeve whose sleeve value has just been reset at the sleeve level: drift is
 *  still measured against what the sleeve was worth before the reset, and the
 *  trade is sized into what it is worth after. */
function applyToleranceAndTrade(targetWeights, priceNow, prevUnits, portfolioValue, toleranceFraction, capFraction, targetValue = portfolioValue) {
  const drifted = {};
  if (prevUnits) {
    for (const [sym, u] of Object.entries(prevUnits)) {
      const px = priceNow[sym];
      drifted[sym] = px ? (u * px) / portfolioValue : 0;
    }
  }
  const newUnits = {};
  for (const { symbol, weight: target } of targetWeights) {
    const px = priceNow[symbol];
    if (!px) continue; // no price today — cannot hold or trade into it
    const cur = drifted[symbol] ?? 0;
    const diffPts = Math.abs(target - cur) * 100;
    const overCap = cur > capFraction;
    const isNewName = !(prevUnits && symbol in prevUnits);
    if (!isNewName && !overCap && diffPts < toleranceFraction * 100) {
      // within tolerance and not over cap — leave the unit count alone
      newUnits[symbol] = prevUnits[symbol];
    } else {
      newUnits[symbol] = (targetValue * target) / px;
    }
  }
  return newUnits;
}

/** A reconstitution moves no money in or out of the index, but the book
 *  applyToleranceAndTrade returns is worth value x (retained drifted weights +
 *  traded target weights), not value. Scales every unit (in place) by
 *  k = value / sum(units x price) so the book is whole again — the step the
 *  Triens Quality sleeve takes below, and the research engine's renormalised
 *  weight vector after the tolerance substitution (qrev-backtest.py run()).
 *  Returns k; the units are left untouched when k is 1 to within 1e-12. */
function renormaliseBook(units, priceNow, value) {
  let book = 0;
  for (const [sym, u] of Object.entries(units)) book += u * (priceNow[sym] ?? 0);
  if (!(book > 0) || !(value > 0)) return 1;
  const k = value / book;
  if (Math.abs(k - 1) > 1e-12) for (const sym of Object.keys(units)) units[sym] *= k;
  return k;
}

/** sum(units x price) over the names with a price today. */
function bookValueAt(units, priceNow) {
  let value = 0;
  for (const [sym, u] of Object.entries(units ?? {})) if (priceNow[sym]) value += u * priceNow[sym];
  return value;
}

/** The weight a record line shows for one name: units x price over the book
 *  value, to four decimals; 0 for a name with no units or no price, null when
 *  the book has no value. Every line writes this, a reconstitution day
 *  included, so the weight column is always the book the level is computed
 *  from. */
function bookWeight(units, priceNow, sym, bookValue) {
  if (!bookValue) return null;
  return Math.round((((units?.[sym] ?? 0) * (priceNow[sym] ?? 0)) / bookValue) * 10000) / 10000;
}

// =========================================================================
//  Main
// =========================================================================
function quarterKey(dateStr) {
  const [y, m] = dateStr.split('-').map(Number);
  return `${y}Q${Math.floor((m - 1) / 3) + 1}`;
}
function quarterStartDate(dateStr) {
  const [y, m] = dateStr.split('-').map(Number);
  const qStartMonth = Math.floor((m - 1) / 3) * 3 + 1;
  return `${y}-${String(qStartMonth).padStart(2, '0')}-01`;
}

function lastLine(file) {
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  return lines.length ? JSON.parse(lines[lines.length - 1]) : null;
}

/** The names in `members` (in that order) that have no usable price in
 *  `prices`: a usable price is a finite number above zero. */
function unpricedMembers(members, prices) {
  return members.filter((sym) => {
    const p = prices[sym];
    return !(typeof p === 'number' && Number.isFinite(p) && p > 0);
  });
}

/** Fail-closed basket marks (owner 2026-09-30; desk-check K02). A basket's
 *  navPerShare is sum(units x price) over the WHOLE book, so a held name with
 *  no usable price today can neither be left out of it — that posts a NAV low
 *  by the name's weight, and a missing BTC takes the qX20 basket down 59% in
 *  six band steps — nor be filled from an older price. The run then posts
 *  nothing to the basket vault (no setNav, no setRefPrice, no registry diff),
 *  the vault keeps its last marks, and the next run tries again: the same
 *  `freeze` stance as a reconstitution deferred on a degraded source, in the
 *  same shape as `sources.reconstitutionDeferred`. A deferral is not a
 *  failure — the caller returns normally, the process exits 0, and the
 *  workflow neither stops its later steps nor opens a failure issue. The
 *  reason goes to the log, as a workflow warning, and to the step summary. */
function deferBasketMarks(dateStr, missing) {
  const deferred = {
    markDeferred: 'missing-price',
    policy: 'freeze',
    index: INDEX,
    date: dateStr,
    missing,
    marketsSource,
    retry: 'next run',
  };
  const line =
    `${RULEBOOK.ticker} basket marks DEFERRED — no usable price today for ${missing.join(', ')}: ` +
    'nothing posted to the basket vault this run, which keeps its last marks (RUNBOOK failure mode 6)';
  console.warn(line);
  console.warn(`markDeferred ${JSON.stringify(deferred)}`);
  if (process.env.GITHUB_ACTIONS === 'true') console.log(`::warning title=${RULEBOOK.ticker} basket marks deferred::${line}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `- **${RULEBOOK.ticker}** basket marks deferred — \`markDeferred: missing-price\`, policy \`freeze\`: ` +
          `no usable price for ${missing.map((s) => `\`${s}\``).join(', ')} (markets: ${marketsSource}). ` +
          'Nothing posted to the basket vault; the next run tries again.\n'
      );
    } catch (e) {
      console.warn(`  could not write the step summary: ${e.message}`);
    }
  }
  return deferred;
}

/** Basket marks on a record-writing leg run LAST: record line → state →
 *  anchor → marks (2026-10-01). The basket vault is a testnet contract the
 *  record does not depend on, so a mark that throws — a reverted post, a
 *  failed RPC read inside basket-mark, a NAV the band steps cannot reach —
 *  must not cost the day its line or its anchor. It is reported here
 *  (`markFailed` line, workflow error, step summary) and the process exits 1,
 *  so the run is still marked failed and the paper-index-failure issue opens;
 *  the line, the state and the anchor entry are already on disk for the
 *  workflow's "Commit records" step. A same-day re-run re-posts the marks
 *  only (the record-exists path). */
async function markAfterRecord(record, dateStr, mark) {
  try {
    await mark();
  } catch (e) {
    // One line for the log, the annotation and the summary: viem's short
    // message plus its details (the revert reason or the RPC error) when the
    // short message does not already carry them.
    const short = e?.shortMessage ? String(e.shortMessage) : null;
    const details = e?.details ? String(e.details) : '';
    const msg = String(short ? (details && !short.includes(details) ? `${short} ${details}` : short) : e?.message ?? e)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300);
    const anchored = fs.existsSync(ANCHORS_PATH) && fs.readFileSync(ANCHORS_PATH, 'utf8').includes(`"headHash":"${record.hash}"`);
    const failed = { markFailed: true, index: INDEX, date: dateStr, seq: record.seq, recordWritten: true, anchored, error: msg };
    const line =
      `${RULEBOOK.ticker} basket marks FAILED after record #${record.seq} was written` +
      `${anchored ? ' and anchored' : ' (not anchored this run)'}: ${msg}`;
    console.error(e);
    console.error(line);
    console.error(`markFailed ${JSON.stringify(failed)}`);
    if (process.env.GITHUB_ACTIONS === 'true') console.log(`::error title=${RULEBOOK.ticker} basket marks failed::${line}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try {
        fs.appendFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          `- **${RULEBOOK.ticker}** basket marks failed after record #${record.seq} ` +
            `(${anchored ? 'written and anchored' : 'written, not anchored'}): ${msg}\n`
        );
      } catch (err) {
        console.warn(`  could not write the step summary: ${err.message}`);
      }
    }
    process.exitCode = 1;
  }
}

/**
 * qX20 is not a paper index: its book lives in keeper/state.json, written by
 * update-nav.mjs (which keeps posting the NAV-tracker vault and is not
 * touched). This leg marks the qX20 BASKET vault from that same book — the
 * same code path as the paper indexes — and writes no record and no anchor.
 * A book name without a usable price today defers the whole mark
 * (deferBasketMarks) instead of leaving the name out of the level.
 */
async function markQx20Basket() {
  const dateStr = todayUTC();
  const statePath = path.join(HERE, 'state.json');
  if (!fs.existsSync(statePath)) throw new Error('keeper/state.json (the qX20 model book) is missing');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  console.log(`\n=== ${RULEBOOK.ticker} basket mark — ${dateStr}${DRY_RUN ? ' [DRY RUN]' : ''} (book: keeper/state.json @ ${state.updatedAt}) ===`);

  const markets = await fetchCoinGeckoMarketsTop500(dateStr);
  const priceNow = Object.fromEntries([...bySymbol(markets).entries()].map(([s, m]) => [s, m.price]));
  applyTestDrop(priceNow);
  const members = Object.keys(state.units);
  const missing = unpricedMembers(members, priceNow);
  if (missing.length) {
    deferBasketMarks(dateStr, missing);
    return;
  }
  let level = 0;
  for (const [sym, u] of Object.entries(state.units)) level += u * priceNow[sym];
  console.log(`level ${level.toFixed(6)} from ${members.length} constituents (update-nav.mjs's last posted level ${state.level})`);

  // Membership only moves at update-nav.mjs's monthly reconstitution, so any
  // difference between the book and the vault's registry IS a reconstitution
  // for the purpose of the pending-registry file.
  await markBasket({
    index: INDEX,
    basket: RULEBOOK.basket,
    level,
    navBase: RULEBOOK.basket?.navBase ?? RULEBOOK.genesisLevel,
    prices: priceNow,
    members,
    reconstituted: true,
    dryRun: DRY_RUN,
    keeperDir: HERE,
    date: dateStr,
  });
}

// =========================================================================
//  Sleeve indexes — Barbell (BTC / working capital), Triens (+ Quality)
// =========================================================================
/**
 * These two hold SLEEVES, not one ranked basket. What a sleeve index does on a
 * given day:
 *
 *   every day        mark BTC at today's price, accrue the working-capital
 *                    proxy by one day per calendar day since the last run,
 *                    mark the Quality names (Triens). No trading.
 *   reconstitution   (first run after a quarter boundary) recompute the
 *                    Quality basket, work out the sleeve targets including the
 *                    empty-seat spill, and reset the sleeves to target unless
 *                    every one of them is already within the tolerance.
 *
 * Interest accrued in working capital therefore stays in that sleeve between
 * resets and is redistributed only at the quarterly reset — which is what the
 * backtest did (barbell_common.py: weekly accrual, quarterly reset).
 */

/** Last-known-price carry (qX20 §9, cited by barbell.md §9 and triens.md §9):
 *  a held constituent with no price today is marked at its last known price
 *  for at most this many consecutive runs. After that the run FAILS rather
 *  than reporting a level built on a price nobody has seen in four runs. */
const MAX_STALE_RUNS = 3;

function priceWithCarry(sym, priceNow, stale) {
  const live = priceNow[sym];
  if (live > 0) {
    stale[sym] = { price: live, runs: 0 };
    return live;
  }
  const s = stale[sym];
  if (!s || !(s.price > 0)) {
    throw new Error(`${sym}: no price today and no carried price — the book cannot be marked (rulebook §9)`);
  }
  s.runs = (s.runs ?? 0) + 1;
  if (s.runs > MAX_STALE_RUNS) {
    throw new Error(
      `${sym}: no live price for ${s.runs} consecutive runs (limit ${MAX_STALE_RUNS}, rulebook §9) — run stopped, no record written`
    );
  }
  console.warn(`  ${sym}: no live price today — marked at the last known ${s.price} (carry ${s.runs} of ${MAX_STALE_RUNS})`);
  return s.price;
}

/** Sleeve target weights on a reconstitution day. Empty Quality seats spill to
 *  working capital, 1/N of the Quality sleeve each (triens.md §6, owner
 *  2026-09-21 D4) — not to BTC, which would quietly make the product 70-80%
 *  BTC and a different product from the one the name describes. */
function sleeveTargets(rb, seatsFilled, targetCount) {
  const t = {
    monetary: rb.sleeves.monetary.targetWeight,
    workingCapital: rb.sleeves.workingCapital.targetWeight,
  };
  if (rb.sleeves.quality) {
    const filled = Math.max(0, Math.min(seatsFilled ?? 0, targetCount));
    t.quality = rb.sleeves.quality.targetWeight * (filled / targetCount);
    t.workingCapital += rb.sleeves.quality.targetWeight * ((targetCount - filled) / targetCount);
  }
  return t;
}

/** Triens's Quality sleeve: the qREV universe and the qREV data path, with the
 *  issuance ratio as a GATE (θ = 1) instead of a weight adjustment, and ranked
 *  by net revenue instead of by P/HR. Everything else — the gates, the rank
 *  buffer, the two-quarter hysteresis, the 2% floor, the 35% cap — is the same
 *  rule, run by the same code. */
async function computeQualityMembers(dateStr, markets, incumbents, onNotice, ranking) {
  const rb = RULEBOOK;
  const theta = rb.eligibility.issuanceGate.theta;
  const byNetRevenue = byNetRevenueDescending;

  const { evaluated, sourceStats } = await evaluateRevenueUniverse(dateStr, markets, rb.eligibility, {
    issuanceGateTheta: theta,
  });
  const { memberRows, finalMembers, nextOnNotice, eligibleCount } = resolveMembership({
    evaluated,
    incumbents,
    onNotice,
    ranking,
    rank: byNetRevenue,
    shortRule: 'the empty seats go to the working-capital sleeve (rulebook §6)',
  });

  printRevenueLedger(
    `  --- ${rb.ticker} quality-sleeve ledger (issuance gate θ ≤ ${theta}; all candidates considered) ---`,
    evaluated,
    finalMembers,
    byNetRevenue,
    (e) => ` netRev12m=${e.netRevenue12m} issuance/hr=${e.issuanceRatio ?? '∞ (unmeasured or no revenue)'}`
  );
  if (eligibleCount < rb.viability.minimumEligibleNames) {
    console.log(
      `  viability: ${eligibleCount} eligible name(s), below the rulebook's floor of ${rb.viability.minimumEligibleNames} (§12-1). ` +
        'The level is still recorded — it is a record of what the rule would have done, including the quarters where the rule says do not launch.'
    );
  }
  return { memberRows, evaluated, nextOnNotice, sourceStats, eligibleCount };
}

async function runSleeveIndex() {
  const rb = RULEBOOK;
  const dateStr = todayUTC();
  const prevRecord = lastLine(RECORDS_PATH);

  if (!DRY_RUN && prevRecord && prevRecord.date >= dateStr) {
    console.log(`${INDEX}: record for ${dateStr} already exists (append-only — not rewritten)`);
    // Same re-post path as the ranked indexes (2026-09-22, testnet baskets for
    // the sleeve indexes): a re-run after a deploy or a failed chain leg marks
    // the basket from the state the earlier run left, without touching the
    // record. Working capital is one registry asset, symbol WC, priced at the
    // sleeve's unit value.
    const st = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : null;
    if (st?.sleeves && RULEBOOK.basket?.vault) {
      const mk = await fetchCoinGeckoMarketsTop500(dateStr);
      const px = Object.fromEntries([...bySymbol(mk).entries()].map(([s, m]) => [s, m.price]));
      const btcSym = rb.sleeves.monetary.assets[0];
      const wcSt = st.sleeves.workingCapital ?? {};
      px.WC = wcSt.unitValue ?? 1;
      const qUnitsSt = st.sleeves.quality?.units ?? {};
      // Fail-closed, as every basket mark (deferBasketMarks): a re-post has no
      // record-side rule to follow, so a name without a usable price defers
      // the marks instead of dropping out of the level.
      const missing = unpricedMembers([btcSym, ...Object.keys(qUnitsSt)], px);
      if (missing.length) {
        deferBasketMarks(dateStr, missing);
        return;
      }
      let lv = (st.sleeves.monetary?.units?.[btcSym] ?? 0) * px[btcSym] + (wcSt.units ?? 0) * px.WC;
      for (const [sym, u] of Object.entries(qUnitsSt)) lv += u * px[sym];
      await markBasket({
        index: INDEX, basket: RULEBOOK.basket, level: lv,
        navBase: RULEBOOK.basket.navBase ?? RULEBOOK.genesisLevel, prices: px,
        members: [btcSym, 'WC', ...Object.keys(qUnitsSt)], reconstituted: prevRecord.reconstituted === true,
        dryRun: DRY_RUN, keeperDir: HERE, date: dateStr,
      });
    }
    return;
  }

  const state = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : null;
  const hasQuality = !!rb.sleeves.quality;
  let qUnits = state?.sleeves?.quality?.units ?? null;
  const incumbents = qUnits ? Object.keys(qUnits) : [];
  const onNotice = new Set(state?.onNotice ?? []);
  const stale = { ...(state?.stalePrices ?? {}) };

  console.log(`\n=== ${rb.ticker} (${rb.name}) — ${dateStr}${DRY_RUN ? ' [DRY RUN]' : ''} ===`);
  console.log(
    `NOT IN FORCE — rules-only level; inception ${rb.inception.date ?? 'not anchored'}, ` +
      `working capital held as the ${WC_PROXY_ID} proxy (keeper/rulebooks/${INDEX}.json)`
  );

  const markets = await fetchCoinGeckoMarketsTop500(dateStr);
  const marketsBySym = bySymbol(markets);
  const priceNow = Object.fromEntries([...marketsBySym.entries()].map(([s, m]) => [s, m.price]));
  applyTestDrop(priceNow);

  // ---------------------------------------------- working-capital accrual
  const { series: dtb3, source: wcSource, degraded: wcDegraded, notes: wcNotes } = await loadDTB3({
    cacheDir: CACHE_DIR,
    dateKey: dateStr,
    snapshotDir: WC_SNAPSHOT_DIR,
    writeSnapshot: !DRY_RUN, // the snapshot is tracked
  });
  for (const note of wcNotes) {
    console.warn(`  ${note}`);
    if (process.env.GITHUB_ACTIONS === 'true') console.log(`::warning title=${RULEBOOK.ticker} working-capital rate::${note}`);
  }
  // Said here as well as at the end (reportWcDegraded): a later step can throw.
  if (wcDegraded && process.env.GITHUB_ACTIONS === 'true') {
    console.log(
      `::warning title=${RULEBOOK.ticker} working-capital rate::FRED DTB3 not read (${wcDegraded.reasons.join('; ')}) — ` +
        `this run uses the saved copy ${wcDegraded.copy}, last print ${wcDegraded.lastPrint}`
    );
  }
  const wcPrev = state?.sleeves?.workingCapital ?? null;
  const wcUnitValuePrev = wcPrev?.unitValue ?? 1;
  const { factor: wcFactor, days: wcDays } = accrue(dtb3, wcPrev?.lastAccrual ?? dateStr, dateStr);
  const wcUnitValue = wcUnitValuePrev * wcFactor;
  const wcRate = rateOn(dtb3, dateStr);
  console.log(
    `working capital (${WC_PROXY_ID} proxy): unit ${wcUnitValuePrev.toFixed(8)} → ${wcUnitValue.toFixed(8)} ` +
      `over ${wcDays.length} day(s) (+${((wcFactor - 1) * 100).toFixed(6)}%), DTB3 ${wcRate.rate}% p.a. as of ${wcRate.asOf} [${wcSource}]`
  );

  // ------------------------------------------------- mark the existing book
  const btcSym = rb.sleeves.monetary.assets[0];
  const btcPrice = priceWithCarry(btcSym, priceNow, stale);
  const qPrices = {};
  if (qUnits) for (const sym of Object.keys(qUnits)) qPrices[sym] = priceWithCarry(sym, priceNow, stale);
  const priceAll = { ...priceNow, ...qPrices, [btcSym]: btcPrice };

  const qBookValue = (units) =>
    units ? Object.entries(units).reduce((sum, [sym, u]) => sum + u * (priceAll[sym] ?? 0), 0) : 0;

  let btcUnits = state?.sleeves?.monetary?.units?.[btcSym] ?? null;
  let wcUnits = wcPrev?.units ?? null;
  let btcValue = btcUnits ? btcUnits * btcPrice : 0;
  let wcValue = wcUnits ? wcUnits * wcUnitValue : 0;
  let qValue = qBookValue(qUnits);
  let level = state ? btcValue + wcValue + qValue : rb.genesisLevel;

  const reconDue = !state || state.lastReconQuarter !== quarterKey(dateStr);
  const reconDeferred = reconDue && state ? await reconDeferralReason(dateStr) : null;
  const shouldReconstitute = reconDue && !reconDeferred;
  const tol = rb.reconstitution.tolerance.thresholdPoints / 100;
  let reconstituted = false;
  let nextOnNotice = onNotice;
  let qualityRows = [];
  let seats = state?.seats ?? (hasQuality ? { filled: 0, target: rankingFor(rb, dateStr).targetCount } : null);
  let targets = state?.targets ?? null;
  const sourceInfo = {
    marketsSource,
    workingCapital: { proxy: WC_PROXY_ID, source: wcSource, ratePercent: wcRate.rate, rateAsOf: wcRate.asOf },
    ...(reconDeferred ? { reconstitutionDeferred: reconDeferred } : {}),
  };

  if (shouldReconstitute) {
    reconstituted = true;
    console.log(`reconstitution (${state ? 'quarterly trigger' : 'genesis'}) — quarter ${quarterKey(dateStr)}`);
    let qualityWeights = null;

    if (hasQuality) {
      const ranking = rankingFor(rb, dateStr); // only the Quality sleeve has a ranking block at all
      console.log(
        `  ranking parameters for ${dateStr}: targetCount ${ranking.targetCount}, rank buffer enter ≤ ${ranking.rankBuffer.entryMaxRank} / exit > ${ranking.rankBuffer.exitMinRank}` +
          (ranking.appliedSchedule ? ` (scheduled change ${ranking.appliedSchedule.decision ?? ''} effective ${ranking.appliedSchedule.effectiveFrom})` : ' (base rulebook values)') +
          `; issuance gate θ ≤ ${rb.eligibility.issuanceGate.theta}, ranked by net revenue (descending)`
      );
      const res = await computeQualityMembers(dateStr, markets, incumbents, onNotice, ranking);
      nextOnNotice = res.nextOnNotice;
      sourceInfo.defillama = res.sourceStats;
      qualityRows = res.memberRows;
      dumpEvaluation(dateStr, res.evaluated, qualityRows.map((m) => m.symbol), { eligibleCount: res.eligibleCount, onNotice: [...res.nextOnNotice], sourceStats: res.sourceStats });
      seats = { filled: qualityRows.length, target: ranking.targetCount, eligible: res.eligibleCount };
      qualityWeights = weightQrev(
        qualityRows,
        rb.weighting.floor.fractionOfPositiveNetRevenueSum,
        rb.weighting.cap.maxWeight
      );
      for (const w of qualityWeights) if (!priceAll[w.symbol]) priceAll[w.symbol] = priceNow[w.symbol];
    }

    targets = sleeveTargets(rb, seats?.filled, seats?.target ?? 1);

    if (!state) {
      level = rb.genesisLevel;
      btcValue = level * targets.monetary;
      wcValue = level * targets.workingCapital;
      qValue = hasQuality ? level * targets.quality : 0;
      console.log(`  genesis: level ${level} split into the sleeve targets below (no prior book to compare against)`);
    } else {
      const drifted = { monetary: btcValue / level, workingCapital: wcValue / level };
      if (hasQuality) drifted.quality = qValue / level;
      let worst = { sleeve: null, gap: -1 };
      for (const k of Object.keys(targets)) {
        const gap = Math.abs(targets[k] - (drifted[k] ?? 0));
        console.log(
          `  sleeve ${k.padEnd(15)} target ${(targets[k] * 100).toFixed(1).padStart(5)}%  drifted ${((drifted[k] ?? 0) * 100).toFixed(1).padStart(5)}%  gap ${(gap * 100).toFixed(1)}pp`
        );
        if (gap > worst.gap) worst = { sleeve: k, gap };
      }
      if (worst.gap < tol) {
        console.log(
          `  every sleeve is within the ${rb.reconstitution.tolerance.thresholdPoints}-point tolerance ` +
            `(worst ${(worst.gap * 100).toFixed(1)}pp, ${worst.sleeve}) — no value moves between sleeves`
        );
      } else {
        console.log(
          `  sleeve reset: ${worst.sleeve} is ${(worst.gap * 100).toFixed(1)}pp from target, outside the ` +
            `${rb.reconstitution.tolerance.thresholdPoints}-point tolerance — every sleeve goes back to target`
        );
        btcValue = level * targets.monetary;
        wcValue = level * targets.workingCapital;
        qValue = hasQuality ? level * targets.quality : 0;
      }
    }

    btcUnits = btcValue / btcPrice;
    wcUnits = wcValue / wcUnitValue;

    if (hasQuality) {
      // Inside the sleeve: the qREV per-name rule (5 points, cap always cut),
      // measured against the sleeve's pre-trade value and sized into its
      // post-reset value.
      const driftBase = qBookValue(qUnits) || qValue;
      qUnits = applyToleranceAndTrade(qualityWeights, priceAll, qUnits, driftBase, tol, rb.weighting.cap.maxWeight, qValue);
      // The reconstitution moves no money in or out of the index, so the book
      // has to stay whole: the tolerance-retained names leave a residual, and
      // it is normalised away inside the sleeve — the same thing the research
      // engine does by renormalising its weight vector after the tolerance
      // substitution (qquality-backtest.py run()).
      const traded = qBookValue(qUnits);
      if (traded > 0 && qValue > 0) {
        const k = qValue / traded;
        if (Math.abs(k - 1) > 1e-12) {
          if (Math.abs(k - 1) > 0.005) console.log(`  quality sleeve normalised by ×${k.toFixed(6)} after the per-name tolerance (residual kept inside the sleeve)`);
          for (const sym of Object.keys(qUnits)) qUnits[sym] *= k;
        }
      }
    }
  } else {
    console.log('mark-to-market only — no reconstitution, no drift band, no trading');
    if (!targets) targets = sleeveTargets(rb, seats?.filled, seats?.target ?? 1);
  }

  // The book after whatever the day did.
  btcValue = btcUnits * btcPrice;
  wcValue = wcUnits * wcUnitValue;
  qValue = qBookValue(qUnits);
  level = btcValue + wcValue + qValue;

  const r4 = (x) => Math.round(x * 10000) / 10000;
  const members = [
    {
      symbol: btcSym,
      sleeve: 'monetary',
      weight: r4(btcValue / level),
      price: btcPrice,
      units: btcUnits,
      marketCap: marketsBySym.get(btcSym)?.marketCap ?? null,
    },
    {
      symbol: 'WC',
      sleeve: 'workingCapital',
      weight: r4(wcValue / level),
      price: Math.round(wcUnitValue * 1e8) / 1e8,
      units: wcUnits,
      proxy: WC_PROXY_ID,
      ratePercent: wcRate.rate,
      rateAsOf: wcRate.asOf,
    },
  ];
  for (const [sym, u] of Object.entries(qUnits ?? {})) {
    const row = qualityRows.find((m) => m.symbol === sym);
    const m = {
      symbol: sym,
      sleeve: 'quality',
      weight: r4((u * (priceAll[sym] ?? 0)) / level),
      price: priceAll[sym] ?? null,
      units: u,
      marketCap: marketsBySym.get(sym)?.marketCap ?? null,
    };
    if (row) {
      m.holderRevenue12m = row.holderRevenue12m ?? null;
      m.issuance12m = row.issuance12m ?? null;
      m.netRevenue12m = row.netRevenue12m ?? null;
      m.issuanceRatio = row.issuanceRatio ?? null;
      m.issuanceSource = row.issuanceSource ?? null;
      if (row.issuanceDisagreement) {
        m.issuanceGecko = row.issuanceGecko;
        m.issuanceCmc = row.issuanceCmc;
        m.issuanceDisagreement = true;
      }
      if (row.listingDisagreement) {
        m.listingDateCmc = row.listingDateCmc;
        m.listingDateGecko = row.listingDateGecko;
        m.listingDisagreement = true;
      }
    }
    members.push(m);
  }

  // §9 trigger log over the Quality sleeve's held names (Triens; Barbell's
  // rulebook defines no triggerLog, so null and no field). Log only.
  const specialSituation = await logSpecialSituation(Object.keys(qUnits ?? {}), marketsBySym, dateStr);

  const record = {
    seq: prevRecord ? prevRecord.seq + 1 : 0,
    date: dateStr,
    observedAt: new Date().toISOString(),
    index: RULEBOOK.ticker,
    level: Math.round(level * 1e6) / 1e6,
    wcProxy: WC_PROXY_ID,
    sleeves: {
      monetary: { targetWeight: targets.monetary, weight: r4(btcValue / level), value: Math.round(btcValue * 1e6) / 1e6 },
      workingCapital: {
        targetWeight: Math.round(targets.workingCapital * 1e6) / 1e6,
        weight: r4(wcValue / level),
        value: Math.round(wcValue * 1e6) / 1e6,
        unitValue: Math.round(wcUnitValue * 1e8) / 1e8,
        proxy: WC_PROXY_ID,
        ratePercent: wcRate.rate,
        rateAsOf: wcRate.asOf,
        daysAccrued: wcDays.length,
      },
      ...(hasQuality
        ? {
            quality: {
              targetWeight: Math.round(targets.quality * 1e6) / 1e6,
              weight: r4(qValue / level),
              value: Math.round(qValue * 1e6) / 1e6,
              seatsFilled: seats?.filled ?? 0,
              seatsTarget: seats?.target ?? null,
              eligible: seats?.eligible ?? null,
              emptySeats: Math.max(0, (seats?.target ?? 0) - (seats?.filled ?? 0)),
            },
          }
        : {}),
    },
    members,
    reconstituted,
    ...(specialSituation ? { specialSituation } : {}),
    sources: sourceInfo,
    prevHash: prevRecord ? prevRecord.hash : null,
  };
  record.hash = sha256(JSON.stringify(record));

  fs.mkdirSync(path.dirname(RECORDS_PATH), { recursive: true });
  fs.appendFileSync(RECORDS_PATH, JSON.stringify(record) + '\n');
  fs.writeFileSync(
    STATE_PATH,
    JSON.stringify(
      {
        updatedAt: record.observedAt,
        level,
        sleeves: {
          monetary: { units: { [btcSym]: btcUnits } },
          workingCapital: { units: wcUnits, unitValue: wcUnitValue, lastAccrual: dateStr, proxy: WC_PROXY_ID },
          ...(hasQuality ? { quality: { units: qUnits ?? {} } } : {}),
        },
        targets,
        seats,
        lastReconQuarter: shouldReconstitute ? quarterKey(dateStr) : state?.lastReconQuarter,
        onNotice: [...nextOnNotice],
        stalePrices: stale,
      },
      null,
      2
    ) + '\n'
  );

  console.log(
    `${RULEBOOK.ticker} #${record.seq} ${dateStr} level=${record.level} sleeves=${Object.keys(record.sleeves).length} ` +
      `members=${members.length} reconstituted=${reconstituted} head=${record.hash.slice(0, 16)}…`
  );
  console.log('book:');
  for (const m of [...members].sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0))) {
    const extra =
      m.sleeve === 'workingCapital'
        ? ` ${WC_PROXY_ID} unit=${m.price} (${m.ratePercent}% p.a. as of ${m.rateAsOf})`
        : m.sleeve === 'quality' && m.netRevenue12m != null
          ? ` netRev12m=${m.netRevenue12m} issuance/hr=${m.issuanceRatio ?? '—'} (${m.issuanceSource ?? '—'})`
          : '';
    console.log(`  ${m.sleeve.padEnd(14)} ${m.symbol.padEnd(8)} ${((m.weight ?? 0) * 100).toFixed(1).padStart(5)}%  price=${m.price ?? '—'}${extra}`);
  }
  if (hasQuality) {
    console.log(
      `quality seats: ${record.sleeves.quality.seatsFilled}/${record.sleeves.quality.seatsTarget} filled, ` +
        `${record.sleeves.quality.emptySeats} empty seat(s) → working capital ` +
        `(target ${(record.sleeves.workingCapital.targetWeight * 100).toFixed(1)}%)`
    );
  }

  await maybeAnchor(record, dateStr);

  // Basket marks (testnet baskets from 2026-09-22; a no-op while
  // basket.vault is null), after the anchor (markAfterRecord). The
  // working-capital sleeve is one registry asset, symbol WC, whose reference
  // price is the sleeve's unit value.
  await markAfterRecord(record, dateStr, () =>
    markBasket({
      index: INDEX,
      basket: RULEBOOK.basket,
      level,
      navBase: RULEBOOK.basket?.navBase ?? RULEBOOK.genesisLevel,
      prices: { ...priceAll, WC: wcUnitValue },
      members: members.map((m) => m.symbol),
      reconstituted,
      dryRun: DRY_RUN,
      keeperDir: HERE,
      date: dateStr,
    })
  );

  if (wcDegraded) reportWcDegraded(record, wcDegraded);
}

/** The closing notice of a sleeve run whose working-capital rate came from a
 *  saved copy because no live read of FRED DTB3 worked
 *  (keeper/working-capital.mjs). The line, the state, the anchor step and the
 *  marks have run as on any day; this only says so and, on a live run, exits 1
 *  so the failure alert opens. A dry run gets its notice as a warning and
 *  keeps its exit code. Not reached when an earlier step throws: a run whose
 *  anchor step fails exits 1 with the anchor error, and what its log says of
 *  the copy is the warning printed when the series was loaded. */
function reportWcDegraded(record, { copy, lastPrint, reasons }) {
  const anchored = fs.existsSync(ANCHORS_PATH) && fs.readFileSync(ANCHORS_PATH, 'utf8').includes(`"headHash":"${record.hash}"`);
  const line =
    (DRY_RUN
      ? `${RULEBOOK.ticker} dry run: line #${record.seq} (${record.date}) went to keeper/dryrun/ only, not to the record. `
      : `${RULEBOOK.ticker} record #${record.seq} (${record.date}) WAS written and ${anchored ? 'anchored' : 'NOT anchored this run'}. `) +
    `Its working-capital rate comes from a saved copy of FRED DTB3, ${copy} (last print ${lastPrint}), ` +
    `because FRED was not read: ${reasons.join('; ')}. ` +
    (DRY_RUN ? 'A live run would fail its step here on purpose.' : 'This step fails on purpose so that the outage is seen.');
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
    } catch (e) {
      console.warn(`  could not write the step summary: ${e.message}`);
    }
  }
  const level = DRY_RUN ? 'warning' : 'error';
  if (process.env.GITHUB_ACTIONS === 'true') console.log(`::${level} title=${RULEBOOK.ticker} working-capital rate from a saved copy::${line}`);
  if (DRY_RUN) {
    console.warn(line);
    return;
  }
  console.error(line);
  process.exitCode = 1;
}

const giwaSepolia = defineChain({
  id: 91342,
  name: 'GIWA Sepolia',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://sepolia-rpc.giwa.io'] } },
});

/** The anchor step, identical for every record-writing leg: calldata-as-
 *  commitment on GIWA Sepolia under the prefix `qxpi-{index}:`, a genuine
 *  no-op when KEEPER_PK is absent. Nonce-safe: the keeper key is shared with
 *  the other crons and the desk. */
async function maybeAnchor(record, dateStr) {
  if (DO_ANCHOR) {
    const pk = process.env.KEEPER_PK;
    if (!pk) {
      console.log(`--anchor requested but KEEPER_PK is not set — skipping anchor (no-op), record above is unanchored.`);
    } else {
      const account = privateKeyToAccount(pk);
      const wallet = createWalletClient({ account, chain: giwaSepolia, transport: http() });
      const publicClient = createPublicClient({ chain: giwaSepolia, transport: http() });
      // Shared key across crons and the desk: on a nonce race, wait and resend
      // (viem refetches the nonce per call); anything else is rethrown
      // (keeper/nonce-race.mjs).
      const hash = await sendNonceSafe(() =>
        wallet.sendTransaction({
          to: account.address,
          value: 0n,
          data: toHex(`qxpi-${INDEX}:` + record.hash),
        })
      );
      await publicClient.waitForTransactionReceipt({ hash });
      fs.appendFileSync(ANCHORS_PATH, JSON.stringify({ date: dateStr, seq: record.seq, headHash: record.hash, txHash: hash }) + '\n');
      console.log(`anchored on GIWA Sepolia: ${hash}`);
    }
  } else {
    console.log('--anchor not passed — no on-chain anchor attempted for this run.');
  }
}

/** Before today's work, an anchoring run with the key anchors every line an
 *  earlier run wrote but did not anchor (keeper/late-anchor.mjs; Triens #53,
 *  2026-11-16), each entry dated with its line's own date. Never in a dry run.
 *  A failure here is reported and makes the run exit 1, but today's line is
 *  still computed and anchored: the next anchoring run tries the old line
 *  again. */
async function anchorLateLines() {
  if (!DO_ANCHOR || DRY_RUN || !process.env.KEEPER_PK) return;
  if (unanchoredLines(readJsonl(RECORDS_PATH), readJsonl(ANCHORS_PATH)).length === 0) return;
  const account = privateKeyToAccount(process.env.KEEPER_PK);
  try {
    await anchorUnanchored({
      recordsPath: RECORDS_PATH,
      anchorsPath: ANCHORS_PATH,
      prefix: `qxpi-${INDEX}:`,
      wallet: createWalletClient({ account, chain: giwaSepolia, transport: http() }),
      publicClient: createPublicClient({ chain: giwaSepolia, transport: http() }),
      address: account.address,
    });
  } catch (e) {
    const msg = String(e?.shortMessage ?? e?.message ?? e).replace(/\s+/g, ' ').trim().slice(0, 300);
    console.error(e);
    console.error(`${RULEBOOK.ticker}: late anchor FAILED — a line written earlier is still unanchored; the next anchoring run tries again: ${msg}`);
    if (process.env.GITHUB_ACTIONS === 'true') console.log(`::error title=${RULEBOOK.ticker} late anchor failed::${msg}`);
    process.exitCode = 1;
  }
}

/** Why a due reconstitution cannot run today, or null when it can. Called
 *  only on a day a reconstitution is due and a book exists (genesis has
 *  nothing to freeze). Membership sources per leg: the CoinGecko top-500
 *  pull (qREV, Triens' Quality sleeve, and every ranked leg's trade prices
 *  per the rulebooks' "price only, no reconstitution"), plus the category
 *  pulls for qDEFI and qAI. Barbell holds no screened names and never defers.
 *  Under PAPER_INDEX_DEGRADED_RECON=cache the reasons are logged and the
 *  reconstitution goes ahead on the snapshot path — except a screen that
 *  would have no listing dates at all, which fails the run. */
async function reconDeferralReason(dateStr) {
  if (INDEX === 'barbell') return null;
  const reasons = [];
  if (marketsDegraded) {
    reasons.push(`CoinGecko coins/markets unreachable, markets from "${marketsSource}" — rulebook marketCapPriceVolume fallback is price only, no reconstitution`);
  }
  const cats = INDEX === 'qdefi' ? ['decentralized-finance-defi'] : INDEX === 'qai' ? RULEBOOK.universe.coingeckoCategories : [];
  for (const cat of cats) {
    try {
      await fetchCoinGeckoCategoryLive(cat, dateStr);
    } catch {
      reasons.push(`CoinGecko category ${cat} ${(categorySources[cat] ?? 'unavailable').split(';')[0]} — rulebook sectorClassification fallback: membership frozen at the last reconstitution`);
    }
  }
  if (reasons.length === 0) return null;
  if (DEGRADED_RECON === 'cache') {
    if (marketsDegraded && (INDEX === 'qrev' || INDEX === 'triens') && !marketsSource.includes('coingecko cache')) {
      throw new Error(
        `${INDEX}: reconstitution due, CoinGecko markets unreachable and no CoinGecko snapshot for listing dates — ` +
          'every age gate would fail; run stopped, no record written'
      );
    }
    console.warn(`  reconstitution on degraded sources (PAPER_INDEX_DEGRADED_RECON=cache): ${reasons.join('; ')}`);
    return null;
  }
  const deferred = { quarter: quarterKey(dateStr), policy: 'freeze', reason: reasons.join('; '), retry: 'next run' };
  console.warn(`reconstitution for ${deferred.quarter} DEFERRED — membership frozen at the last reconstitution: ${deferred.reason}`);
  return deferred;
}

/** qAI's daily price overlay (qai.md §6): qAI holds names below the top-500
 *  cut, so the two AI category pulls — price and market cap of their own —
 *  fill every symbol the top-500 map has no usable price for. Order of
 *  precedence on a symbol collision: the top-500 row first, then the
 *  categories in rulebook order, and within a pull the first (largest)
 *  row with a price above zero. 2026-09-29: when a category pull is
 *  unreachable the overlay is PRICES ONLY from CoinPaprika's full ticker
 *  list (rulebook marketCapPriceVolume fallback); membership is not read
 *  here, so nothing is decided on it. Mutates `priceNow` and `marketsBySym`
 *  (the latter may be null); returns true when CoinPaprika was used. Shared
 *  by the daily mark and the re-post path so both price a held name alike. */
async function overlayQaiCategoryPrices(dateStr, priceNow, marketsBySym) {
  const overlay = (rows) => {
    for (const row of rows) {
      if (!(priceNow[row.symbol] > 0) && row.price > 0) priceNow[row.symbol] = row.price;
      if (marketsBySym && !marketsBySym.has(row.symbol)) marketsBySym.set(row.symbol, row);
    }
  };
  let overlayFromPaprika = false;
  for (const cat of RULEBOOK.universe.coingeckoCategories) {
    let rows;
    try {
      rows = await fetchCoinGeckoCategoryLive(cat, dateStr);
    } catch (e) {
      console.warn(`  category ${cat}: ${e.message} — prices for names outside the top-500 pull come from CoinPaprika`);
      categorySources[cat] = `${categorySources[cat] ?? 'unavailable'}; held names priced from coinpaprika, membership not read`;
      overlayFromPaprika = true;
      continue;
    }
    overlay(rows);
  }
  if (overlayFromPaprika) overlay(await fetchCoinPaprikaRows());
  return overlayFromPaprika;
}

/** The price map of the re-post path (today's record line already exists):
 *  the top-500 pull and, for qAI, the same category overlay and constant
 *  1.0 cash as the daily mark. A name still without a usable price is left
 *  out of the map, so the caller's fail-closed check defers the marks. */
async function repostPrices(dateStr) {
  const mk = await fetchCoinGeckoMarketsTop500(dateStr);
  const px = Object.fromEntries([...bySymbol(mk).entries()].map(([s, m]) => [s, m.price]));
  if (INDEX === 'qai') {
    await overlayQaiCategoryPrices(dateStr, px, null);
    px[CASH_SYM] = 1;
  }
  return px;
}

/** `sources.categorySource` for the record: one string, or null when no
 *  category was touched this run. */
function describeCategorySources() {
  const entries = Object.entries(categorySources);
  if (entries.length === 0) return null;
  const uniq = [...new Set(entries.map(([, v]) => v))];
  return uniq.length === 1 ? uniq[0] : entries.map(([k, v]) => `${k}: ${v}`).join('; ');
}

async function main() {
  if (INDEX === 'qx20') return markQx20Basket();
  await anchorLateLines();
  if (SLEEVE_INDEXES.has(INDEX)) return runSleeveIndex();

  const dateStr = todayUTC();
  const prevRecord = lastLine(RECORDS_PATH);

  if (!DRY_RUN && prevRecord && prevRecord.date >= dateStr) {
    console.log(`${INDEX}: record for ${dateStr} already exists (append-only — not rewritten)`);
    // The basket may still need today's marks (a re-run after a failed
    // chain leg, or the operator re-marking during an auction): mark it from
    // the state the earlier run left, without touching the record.
    const st = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : null;
    if (st?.units && RULEBOOK.basket?.vault) {
      const px = await repostPrices(dateStr);
      // Fail-closed, as every basket mark (deferBasketMarks).
      const missing = unpricedMembers(Object.keys(st.units), px);
      if (missing.length) {
        deferBasketMarks(dateStr, missing);
        return;
      }
      let lv = 0;
      for (const [sym, u] of Object.entries(st.units)) lv += u * px[sym];
      await markBasket({
        index: INDEX, basket: RULEBOOK.basket, level: lv,
        navBase: RULEBOOK.basket.navBase ?? RULEBOOK.genesisLevel, prices: px,
        members: Object.keys(st.units), reconstituted: prevRecord.reconstituted === true,
        dryRun: DRY_RUN, keeperDir: HERE, date: dateStr,
      });
    }
    return;
  }

  const state = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : null;
  const incumbents = state?.units ? Object.keys(state.units) : [];
  const onNotice = new Set(state?.onNotice ?? []);

  console.log(`\n=== ${RULEBOOK.ticker} (${RULEBOOK.name}) — ${dateStr}${DRY_RUN ? ' [DRY RUN]' : ''} ===`);

  const markets = await fetchCoinGeckoMarketsTop500(dateStr);
  const marketsBySym = bySymbol(markets);
  const priceNow = Object.fromEntries([...marketsBySym.entries()].map(([s, m]) => [s, m.price]));

  // qAI holds names below the top-500 cut (KAITO, GRT and the like), so the
  // two AI category pulls — which carry price and market cap of their own —
  // are overlaid onto the daily price map on EVERY run, not only at a
  // reconstitution. Without this a mark-to-market day would silently value a
  // held name at nothing. Cash is priced at a constant 1.0 (qai.md §6: no
  // interest) so it rides through the tolerance and mark paths as a position.
  if (INDEX === 'qai') {
    const overlayFromPaprika = await overlayQaiCategoryPrices(dateStr, priceNow, marketsBySym);
    if (overlayFromPaprika) {
      // A held name with no price would be valued at nothing by the mark
      // below. On a day already running on a fallback, stop instead.
      const unpriced = incumbents.filter((s) => s !== CASH_SYM && !(priceNow[s] > 0));
      if (unpriced.length) {
        throw new Error(`qAI: no price for held ${unpriced.join(', ')} from CoinGecko or CoinPaprika — run stopped, no record written`);
      }
    }
    priceNow[CASH_SYM] = 1;
  }
  applyTestDrop(priceNow);

  // Reconstitute if there's no prior state (genesis), or the calendar quarter
  // has changed since the last reconstitution — "first run after 00:00 UTC on
  // Jan/Apr/Jul/Oct 1" reduces to exactly this for a keeper that runs daily.
  // A due reconstitution whose membership sources are down is deferred to the
  // next run under the default policy (see DEGRADED_RECON).
  const reconDue = !state || state.lastReconQuarter !== quarterKey(dateStr);
  const reconDeferred = reconDue && state ? await reconDeferralReason(dateStr) : null;
  const shouldReconstitute = reconDue && !reconDeferred;
  void quarterStartDate; // kept for documentation/tests; the daily-run keeper doesn't need the exact day boundary

  let units = state?.units ?? null;
  let level = state?.level ?? null;
  let reconstituted = false;
  let members = [];
  let sourceInfo = { marketsSource };
  // qDEFI/qREV: how many names passed the screen on this run (site: ELIGIBLE → HELD), 2026-09-23.
  let rankedEligible = null;
  let nextOnNotice = onNotice;
  // qAI only: seat accounting for the record line, and the disclosure trio per
  // member carried in state so a mark-to-market day can restate it without
  // re-reading the classification sources (membership is frozen between
  // reconstitutions anyway — qai.md §8).
  let qaiCounts = state?.qaiCounts ?? null;
  let qaiMeta = state?.qaiMeta ?? {};

  if (shouldReconstitute) {
    reconstituted = true;
    console.log(`reconstitution (${state ? 'quarterly trigger' : 'genesis'}) — quarter ${quarterKey(dateStr)}`);

    let memberRows, weights;
    if (INDEX === 'qrev') {
      const res = await computeQrevMembers(dateStr, markets, incumbents, onNotice);
      rankedEligible = res.eligibleCount ?? null;
      memberRows = res.memberRows;
      nextOnNotice = res.nextOnNotice;
      sourceInfo.defillama = res.sourceStats;
      weights = weightQrev(memberRows, RULEBOOK.weighting.floor.fractionOfPositiveNetRevenueSum);
      dumpEvaluation(dateStr, res.evaluated, memberRows.map((m) => m.symbol), { eligibleCount: res.eligibleCount, onNotice: [...res.nextOnNotice], sourceStats: res.sourceStats });
    } else if (INDEX === 'qai') {
      const res = await computeQaiMembers(dateStr, incumbents);
      memberRows = res.memberRows;
      sourceInfo.categoryUniverse = res.sourceStats;
      qaiCounts = { eligibleCount: res.eligibleCount, emptySeats: res.emptySeats };
      weights = weightQai(memberRows);
      dumpEvaluation(dateStr, res.evaluated, memberRows.map((m) => m.symbol), { eligibleCount: res.eligibleCount, emptySeats: res.emptySeats, sourceStats: res.sourceStats });
      // Empty seats and whatever the hard cap could not redistribute are cash
      // (qai.md §6). Carried as one more position at price 1 so the tolerance
      // test and the daily mark need no special case.
      const invested = weights.reduce((t, w) => t + w.weight, 0);
      const cashFrac = Math.max(0, 1 - invested);
      qaiMeta = Object.fromEntries(
        memberRows.map((m) => [
          m.symbol,
          {
            bucket: m.bucket,
            bucketSource: m.bucketSource,
            originChain: m.originChain,
            holdableOnGiwa: m.holdableOnGiwa,
            listingSource: m.listingSource,
            capDisagreement: m.capDisagreement === true,
          },
        ])
      );
      console.log(
        `  seats ${memberRows.length}/${RULEBOOK.ranking.targetCount} filled (${res.eligibleCount} eligible, ` +
          `${res.emptySeats} empty) — cash ${(cashFrac * 100).toFixed(2)}%`
      );
      if (cashFrac > 1e-9) weights = [...weights, { symbol: CASH_SYM, weight: cashFrac }];
    } else {
      const res = await computeQdefiMembers(dateStr, markets, incumbents);
      rankedEligible = res.eligibleCount ?? null;
      memberRows = res.memberRows;
      sourceInfo.categoryUniverse = res.sourceStats;
      weights = weightQdefi(memberRows);
      dumpEvaluation(dateStr, res.evaluated, memberRows.map((m) => m.symbol), { eligibleCount: res.eligibleCount, sourceStats: res.sourceStats });
    }

    if (!units) {
      // Genesis: no prior book to compare against — trade straight into target.
      level = RULEBOOK.genesisLevel;
      units = Object.fromEntries(
        weights.map((w) => [w.symbol, priceNow[w.symbol] ? (level * w.weight) / priceNow[w.symbol] : 0])
      );
    } else {
      // Mark the OLD book to today's prices first, so "drifted weight" means
      // something, then apply the 5-point tolerance / always-cut-above-35%.
      let value = 0;
      for (const [sym, u] of Object.entries(units)) if (priceNow[sym]) value += u * priceNow[sym];
      level = value || level;
      units = applyToleranceAndTrade(
        weights,
        priceNow,
        units,
        level,
        RULEBOOK.reconstitution.tolerance.thresholdPoints / 100,
        RULEBOOK.weighting.cap.maxWeight
      );
      // M9 (2026-09-29): the tolerance-retained names leave a residual; spread
      // it over the whole book so sum(units x price) is exactly the pre-trade
      // level. Without this the next mark recomputes the level from the units
      // and the residual becomes a level jump with no cash flow.
      const k = renormaliseBook(units, priceNow, level);
      if (Math.abs(k - 1) > 0.005) console.log(`  book normalised by ×${k.toFixed(6)} after the per-name tolerance (residual spread pro rata, no value in or out)`);
    }

    // `weight` is the book after the trades and the M9 normalisation, valued at
    // today's prices — the same computation a mark-to-market line makes.
    // `targetWeight` is the rule's weight before the tolerance step; it is
    // written on a reconstitution line only.
    const bookValue = bookValueAt(units, priceNow);
    members = weights.map((w) => {
      const row = memberRows.find((m) => m.symbol === w.symbol) || {};
      const out = {
        symbol: w.symbol,
        weight: bookWeight(units, priceNow, w.symbol, bookValue),
        targetWeight: Math.round(w.weight * 10000) / 10000,
        price: priceNow[w.symbol] ?? null,
        marketCap: row.marketCap ?? null,
      };
      if (INDEX === 'qai' && w.symbol !== CASH_SYM) {
        out.volume24h = row.volume24h ?? null;
        out.marketCapCmc = row.marketCapCmc ?? null;
        out.capDisagreement = row.capDisagreement === true;
        out.listingAgeDays = row.listingAgeDays ?? null;
        out.listingSource = row.listingSource ?? null;
        if (row.listingDisagreement) {
          out.listingDateCmc = row.listingDateCmc;
          out.listingDateGecko = row.listingDateGecko;
          out.listingDisagreement = true;
        }
        out.bucket = row.bucket ?? null;
        out.bucketSource = row.bucketSource ?? null;
        out.originChain = row.originChain ?? null;
        out.holdableOnGiwa = row.holdableOnGiwa ?? null;
      }
      if (INDEX === 'qrev') {
        out.holderRevenue12m = row.holderRevenue12m ?? null;
        out.issuance12m = row.issuance12m ?? null;
        out.netRevenue12m = row.netRevenue12m ?? null;
        out.issuanceSource = row.issuanceSource ?? null;
        if (row.issuanceDisagreement) {
          out.issuanceGecko = row.issuanceGecko;
          out.issuanceCmc = row.issuanceCmc;
          out.issuanceDisagreement = true;
        }
        out.phr = row.phr ?? null;
      }
      return out;
    });
  } else {
    console.log('mark-to-market only — no reconstitution, no drift band, no trading');
    let value = 0;
    for (const [sym, u] of Object.entries(units)) {
      if (priceNow[sym]) value += u * priceNow[sym];
      else console.warn(`  ${sym}: no live price today — valued at 0 in today's level (RUNBOOK failure mode 6)`);
    }
    level = value || level;
    members = Object.entries(units).map(([sym, u]) => {
      const out = {
        symbol: sym,
        weight: bookWeight(units, priceNow, sym, level),
        price: priceNow[sym] ?? null,
        marketCap: marketsBySym.get(sym)?.marketCap ?? null,
      };
      if (INDEX === 'qai' && sym !== CASH_SYM) {
        out.volume24h = marketsBySym.get(sym)?.volume24h ?? null;
        const meta = qaiMeta[sym] ?? {};
        // Carried from the last reconstitution: membership (and therefore the
        // classification read behind these) is frozen between reconstitutions.
        out.capDisagreement = meta.capDisagreement === true;
        out.listingSource = meta.listingSource ?? '미확인';
        out.marketCapCmc = null; // not re-read on a mark day
        out.listingAgeDays = null;
        out.bucket = meta.bucket ?? '미확인';
        out.bucketSource = meta.bucketSource ?? '미확인';
        out.originChain = meta.originChain ?? '미확인';
        out.holdableOnGiwa = meta.holdableOnGiwa ?? '미확인';
      }
      return out;
    });
  }

  // Where the CoinGecko category rows came from today (qAI every day, qDEFI
  // on a reconstitution day), and a deferred reconstitution's reason.
  const categorySource = describeCategorySources();
  if (categorySource) sourceInfo.categorySource = categorySource;
  if (reconDeferred) sourceInfo.reconstitutionDeferred = reconDeferred;

  // qAI: cash is a position in the BOOK but not a member of the INDEX. It is
  // split out of the member list and reported as a top-level weight next to
  // the seat accounting (qai.md §2/§6), so a reader can tell "three seats went
  // unfilled" from "the cap left a residue" without re-deriving either.
  let qaiExtras = null;
  if (INDEX === 'qai') {
    const cashRow = members.find((m) => m.symbol === CASH_SYM);
    members = members.filter((m) => m.symbol !== CASH_SYM);
    qaiExtras = {
      eligibleCount: qaiCounts?.eligibleCount ?? null,
      emptySeats: qaiCounts?.emptySeats ?? null,
      cashWeight: cashRow ? cashRow.weight : 0,
      ...(reconstituted ? { cashTargetWeight: cashRow?.targetWeight ?? 0 } : {}),
    };
  }

  // §9 trigger log over the held names (qREV only among the ranked legs —
  // null, and no field, where the rulebook defines no triggerLog). Log only.
  const specialSituation = await logSpecialSituation(members.map((m) => m.symbol), marketsBySym, dateStr);

  const record = {
    seq: prevRecord ? prevRecord.seq + 1 : 0,
    date: dateStr,
    observedAt: new Date().toISOString(),
    index: RULEBOOK.ticker,
    level: Math.round(level * 1e6) / 1e6,
    members,
    reconstituted,
    ...(qaiExtras ?? {}),
    ...(specialSituation ? { specialSituation } : {}),
    // qDEFI/qREV: the screen runs only at a reconstitution, so the count is the
    // last reconstitution's (carried in state with its date) until the next one.
    ...(qaiExtras == null && (rankedEligible ?? state?.eligibleCount) != null
      ? { eligibleCount: rankedEligible ?? state.eligibleCount, eligibleAsOf: rankedEligible != null ? dateStr : state?.eligibleAsOf ?? null }
      : {}),
    sources: sourceInfo,
    prevHash: prevRecord ? prevRecord.hash : null,
  };
  record.hash = sha256(JSON.stringify(record));

  fs.mkdirSync(path.dirname(RECORDS_PATH), { recursive: true });
  fs.appendFileSync(RECORDS_PATH, JSON.stringify(record) + '\n');
  fs.writeFileSync(
    STATE_PATH,
    JSON.stringify(
      {
        updatedAt: record.observedAt,
        level,
        units,
        lastReconQuarter: shouldReconstitute ? quarterKey(dateStr) : state?.lastReconQuarter,
        onNotice: [...nextOnNotice],
        ...(INDEX === 'qai' ? { qaiCounts, qaiMeta } : {}),
        ...(INDEX !== 'qai' && (rankedEligible ?? state?.eligibleCount) != null
          ? { eligibleCount: rankedEligible ?? state.eligibleCount, eligibleAsOf: rankedEligible != null ? dateStr : state?.eligibleAsOf ?? null }
          : {}),
      },
      null,
      2
    ) + '\n'
  );

  console.log(`${RULEBOOK.ticker} #${record.seq} ${dateStr} level=${record.level} members=${members.length} reconstituted=${reconstituted} head=${record.hash.slice(0, 16)}…`);
  console.log('basket:');
  for (const m of [...members].sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0))) {
    const extra = INDEX === 'qrev' ? ` P/HR=${m.phr ?? '—'} netRev12m=${m.netRevenue12m ?? '—'} issuance12m=${m.issuance12m ?? '—'} (${m.issuanceSource ?? '—'})` : '';
    const qai =
      INDEX === 'qai'
        ? ` vol24h=${m.volume24h ?? '—'}` +
          (m.capDisagreement ? ` cmcMcap${m.marketCapCmc != null ? `=${Math.round(m.marketCapCmc)}` : ''}=disagrees` : '') +
          // Age and CMC's cap are measured at a reconstitution; a mark-to-market
          // day does not re-read the classification sources (membership is
          // frozen), so they are simply not printed rather than printed as a
          // dash that would read as missing data.
          (m.listingAgeDays != null ? ` age=${m.listingAgeDays}d(${m.listingSource ?? '—'})` : '') +
          ` bucket=${m.bucket ?? '—'}(${m.bucketSource ?? '—'}) chain=${m.originChain ?? '—'} giwa=${m.holdableOnGiwa ?? '—'}`
        : '';
    console.log(`  ${m.symbol.padEnd(8)} ${((m.weight ?? 0) * 100).toFixed(1).padStart(5)}%  mcap=${m.marketCap ?? '—'}${extra}${qai}`);
  }
  if (qaiExtras) {
    console.log(
      `  ${'CASH'.padEnd(8)} ${((qaiExtras.cashWeight ?? 0) * 100).toFixed(1).padStart(5)}%  ` +
        `(eligible ${qaiExtras.eligibleCount ?? '—'}, empty seats ${qaiExtras.emptySeats ?? '—'}, priced 1.0, no interest — qai.md §6)`
    );
  }

  // The anchor goes before the basket marks (markAfterRecord): a mark that
  // fails must not leave the day's line without its anchor.
  await maybeAnchor(record, dateStr);

  // ------------------------------------------------- basket marks (on-chain)
  // After the record and its anchor, never before: the record is the
  // product; the vault follows it. Skips with a log line when the rulebook
  // has no vault, the key is absent, or this is a dry run
  // (keeper/basket-mark.mjs). A mark that throws is reported and exits 1
  // without touching the line or the anchor (markAfterRecord).
  //
  // Fail-closed (deferBasketMarks): if any name of the book marked today —
  // the book as it stood this morning and the one the day left, which differ
  // only on a reconstitution day — has no usable price, the vault is not
  // marked. The record line above is written either way and is not changed
  // by this: how a record values a name with no price is the rulebook's
  // (qX20 §9, cited by qrev/qdefi/qai.json), not the marking leg's. The
  // anchor above has already run.
  const bookNames = [...new Set([...Object.keys(state?.units ?? {}), ...Object.keys(units ?? {})])];
  const unpriced = unpricedMembers(bookNames, priceNow);
  if (unpriced.length) {
    deferBasketMarks(dateStr, unpriced);
  } else {
    await markAfterRecord(record, dateStr, () =>
      markBasket({
        index: INDEX,
        basket: RULEBOOK.basket,
        level,
        navBase: RULEBOOK.basket?.navBase ?? RULEBOOK.genesisLevel,
        prices: priceNow,
        members: members.map((m) => m.symbol),
        reconstituted,
        dryRun: DRY_RUN,
        keeperDir: HERE,
        date: dateStr,
      })
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
