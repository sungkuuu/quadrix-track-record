/**
 * Basket marking — the on-chain leg of the paper-index keeper.
 *
 * When a rulebook carries a `basket` block with a deployed vault
 * (QuadrixBasketVault v3.1 on GIWA Sepolia), the daily run also:
 *
 *   (a) posts navPerShare = level / navBase × 1e6 (6 decimals), stepped in
 *       ≤ 14.9% increments when the move would exceed the contract's ±15%
 *       band — every step is one transaction and one log line;
 *   (b) posts refPrice for every registry asset from the day's prices, in
 *       the contract's unit (USD × 1e18 per BASE UNIT of the mock, so
 *       price × 1e18 / 10^decimals), with the same stepping; a re-post of
 *       an unchanged price still refreshes refPriceUpdatedAt, which is what
 *       lets auction fills execute (the v3.1 stale-reference guard).
 *       "Registry asset" is read from the vault (assetCount / assets(i),
 *       once per run), not taken from the rulebook: a basket.assets entry
 *       the vault does not hold yet — a new mock listed ahead of its
 *       executeRegistryChange — is skipped with a log line, because
 *       setRefPrice on it reverts NotRegistryAsset and a reverted post
 *       stops the run. The FIRST post on an unset reference (a newly
 *       registered asset) is band-free — the one number nothing on chain
 *       bounds — so it is made only through the same gate the
 *       reconstitution sender applies (keeper/basket-recon.mjs
 *       first-prices): decimals() re-read from the mock and equal to the
 *       rulebook's, and a second independent source (CoinPaprika, or
 *       `pricesB`) within FIRST_PRICE_TOL of the day's price; otherwise
 *       that one post is skipped with a loud line and the reconstitution
 *       run makes it;
 *   (c) on a reconstitution day whose membership differs from the vault's
 *       registry, writes keeper/pending-registry-{index}.json (adds /
 *       removes / a decision-hash placeholder) and logs the
 *       announceRegistryChange / executeRegistryChange calls it WOULD make.
 *       Nothing is announced on chain here: a registry change needs an
 *       anchored decision document first (RUNBOOK, "during a rebalance").
 *       An existing file that already lists the same adds and removes is
 *       kept as it is — it is the work order, and a person fills its
 *       decisionSha256 (the qX20 leg reaches this branch on every run). A
 *       file whose decisionSha256 is filled is NEVER rewritten, whatever
 *       today's diff says (the tuple may already be announced on chain and
 *       the workflow commits this file to public main); a file that is not
 *       JSON is never overwritten either. Only a never-decided order for a
 *       different change is replaced.
 *
 * Day band (2026-11-29, for the 2026-12 redeploy): a vault built from the
 * source of 2026-11-28 (QuadrixBasketVault with refDayBandBps and
 * setRefPrices — told apart from the deployed ones by its code, dayBandShape)
 * also refuses every reference post more than refDayBandBps from the asset's
 * day anchor (refAnchor: the price before that UTC day's first post), with
 * RefDriftTooLarge. On such a vault the target of each asset is first clamped
 * to [anchor − band, anchor + band] — anchor = refAnchor(asset).price when it
 * is today's, else the current refPrice (the post makes it today's) — so a
 * move bigger than the band goes to the band's edge today and the rest
 * follows on the next UTC day's run. The steps toward that clamped target
 * stay ≤ 14.9% (the ±15% per-post band), and the day's posts go out as ONE
 * setRefPrices transaction per step round (normally one: all assets in one
 * tx). A deployed vault (no day band) keeps one setRefPrice per step.
 * A refused reference post (a simulation that reverts or that the node never
 * answers, a failed send, a mined revert) does not stop the run: that asset is
 * left for the day, logged REFUSED, and the run goes on with the next asset;
 * only at the very end (after part (c)) does the run throw, naming every
 * refused post, so the failure is still seen. On the batched path a refused
 * batch is retried asset by asset, so one bad asset cannot keep the others
 * unposted.
 *
 * Reads after a write (2026-12-22): right after GIWA's public RPC has returned
 * a receipt, it can still answer `latest` from the state before that
 * transaction. On 2026-12-21 the simulation of a reference's second step
 * was refused as NavMoveTooLarge although the step was inside the band of the
 * reference on the chain; against the reference from before the first step it
 * is outside the band. So after the call's first receipt, every read of
 * contract state, code or chain time and every simulation here names a block
 * at or above the highest receipt block seen (keeper/readback.mjs). Within
 * that module's bound, a read is repeated while it fails and a simulation only
 * while the node lacks the block; a revert is a refusal at once. A simulation
 * still without an answer at the bound is a refusal too, with the reason "the
 * node did not catch up", and later simulations get one try until one of them
 * succeeds; a read without an answer stops the run. Before the first
 * receipt, and so in a dry run or without a key, each is made once, at
 * `latest` — except the read of the vault's code, which is repeated within the
 * bound there too: an empty answer is never taken as "no day band", and if no
 * code comes the run stops.
 *
 * Every chain write is skipped — with a line saying so — when KEEPER_PK is
 * absent, when the run is a dry run, or when basket.vault is null.
 * Auctions and rebalance execution are not implemented here; see
 * docs/paper-index.md, "Basket marking" and "What is NOT implemented".
 */
import fs from 'node:fs';
import path from 'node:path';
import { createWalletClient, createPublicClient, http, defineChain, parseAbi, getAddress, toFunctionSelector } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sendNonceSafe } from './nonce-race.mjs';
import { retryRead, blockAtLeast, notYetReason, ReadTimeout } from './readback.mjs';

/** Strictly inside the contract's NAV_BAND_BPS (1,500): 14.9%. */
export const STEP_BPS = 1_490n;

/** A first post on an unset reference is band-free, so it needs what the
 *  reconstitution sender needs (keeper/basket-recon.mjs --first-price-tol
 *  default): a second independent source within this relative distance. */
export const FIRST_PRICE_TOL = 0.02;

const giwaSepolia = defineChain({
  id: 91342,
  name: 'GIWA Sepolia',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://sepolia-rpc.giwa.io'] } },
});

const VAULT_ABI = parseAbi([
  'function navPerShare() view returns (uint256)',
  'function refPrice(address) view returns (uint256)',
  'function refPriceUpdatedAt(address) view returns (uint256)',
  'function assetCount() view returns (uint256)',
  'function assets(uint256) view returns (address)',
  'function inRemoval(address) view returns (bool)',
  'function keeper() view returns (address)',
  'function setNav(uint256 newNavPerShare)',
  'function setRefPrice(address asset, uint256 price)',
  'error NotKeeper()',
  'error NavMoveTooLarge()',
  'error RefDriftTooLarge()',
  'error NotRegistryAsset()',
  'error PriceOutOfRange()',
  'error LengthMismatch()',
  'error DuplicateAsset(address asset)',
]);
/** Only on a day-band vault (dayBandShape). */
const DAY_BAND_ABI = parseAbi([
  'function refDayBandBps() view returns (uint256)',
  'function refAnchor(address) view returns (uint256 price, uint64 day, uint64 from)',
  'function setRefPrices(address[] assets_, uint256[] prices)',
  'error NotKeeper()',
  'error NavMoveTooLarge()',
  'error RefDriftTooLarge()',
  'error NotRegistryAsset()',
  'error PriceOutOfRange()',
  'error LengthMismatch()',
  'error DuplicateAsset(address asset)',
]);
const DAY_BAND_SELECTORS = ['refDayBandBps()', 'setRefPrices(address[],uint256[])'].map((sig) => toFunctionSelector(sig));
const ERC20_ABI = parseAbi(['function decimals() view returns (uint8)']);

/**
 * The sequence of marks that walks `current` to `target` without any single
 * post moving more than STEP_BPS. The first post on an unset reference
 * (current = 0) is band-free and lands in one step. Pure; exported for tests.
 */
export function stepsTo(current, target) {
  current = BigInt(current);
  target = BigInt(target);
  if (target <= 0n) throw new Error('target must be positive');
  if (current === 0n || current === target) return current === target ? [] : [target];
  const out = [];
  let cur = current;
  // A 100× move is ~33 steps; 1,000 bounds any sane target and stops a loop
  // on a value too small to move inside the band (integer floors), which is
  // reported rather than posted.
  for (let guard = 0; guard < 1_000; guard++) {
    const hi = (cur * (10_000n + STEP_BPS)) / 10_000n;
    const lo = (cur * (10_000n - STEP_BPS) + 9_999n) / 10_000n; // ceil, stays inside the band
    let next;
    if (target > hi) next = hi;
    else if (target < lo) next = lo;
    else next = target;
    if (next === cur) throw new Error(`cannot step from ${cur} toward ${target} inside the band — value too small`);
    out.push(next);
    cur = next;
    if (cur === target) break;
  }
  if (cur !== target) throw new Error(`stepping did not converge from ${current} to ${target}`);
  return out;
}

/** price (USD, float) → the contract's refPrice unit for a mock with `decimals`. */
export function toRefPrice(priceUsd, decimals) {
  // 12 significant digits of the float, then integer arithmetic.
  const scaled = BigInt(Math.round(priceUsd * 1e12));
  return (scaled * 10n ** 18n) / (10n ** 12n * 10n ** BigInt(decimals));
}

/** level / navBase → navPerShare (6 decimals). */
export function toNav(level, navBase) {
  const v = Math.round((level / navBase) * 1e6);
  if (!(v > 0)) throw new Error(`nav computes to ${v}`);
  return BigInt(v);
}

/**
 * Whether the vault's code is the day-band source (refDayBandBps and
 * setRefPrices both dispatched: PUSH4 of each selector). Pure; exported for
 * tests. The deployed baskets carry neither.
 */
export function dayBandShape(code) {
  const c = String(code ?? '').toLowerCase();
  const hits = DAY_BAND_SELECTORS.filter((sel) => c.includes(`63${sel.slice(2)}`));
  if (hits.length === 1) throw new Error(`vault code dispatches only one of refDayBandBps / setRefPrices — not a vault this keeper knows`);
  return hits.length === 2;
}

/**
 * The day band's window around `anchor`, exactly as the contract tests it
 * (drift = anchor × band / 10,000, floored; a post p is accepted when
 * anchor − drift ≤ p ≤ anchor + drift). Pure; exported for tests.
 */
export function dayBandWindow(anchor, bandBps) {
  anchor = BigInt(anchor);
  const drift = (anchor * BigInt(bandBps)) / 10_000n;
  return { lo: anchor - drift, hi: anchor + drift };
}

/**
 * Today's anchor of an asset: refAnchor's price when its day is today (the
 * keeper or another run already posted today), else the current reference
 * (today's first post will record it as the anchor). Pure; exported for tests.
 */
export function todaysAnchor(refAnchor, current, today) {
  const [price, day] = Array.isArray(refAnchor) ? refAnchor : [refAnchor.price, refAnchor.day];
  return BigInt(day) === BigInt(today) && BigInt(price) !== 0n ? BigInt(price) : BigInt(current);
}

/** `target` clamped into the day band around `anchor`. Pure; exported for tests. */
export function clampToDayBand(target, anchor, bandBps) {
  const { lo, hi } = dayBandWindow(anchor, bandBps);
  target = BigInt(target);
  return target > hi ? hi : target < lo ? lo : target;
}

/**
 * Step rounds for a batched post: round k holds every asset's k-th step, so
 * no asset appears twice in one setRefPrices call (DuplicateAsset). `plans`
 * is [{ address, steps: [bigint…] }]; each round entry keeps `plan`, the
 * original object, so a refusal marks it for every later round. Pure;
 * exported for tests.
 */
export function stepRounds(plans) {
  const n = Math.max(0, ...plans.map((p) => p.steps.length));
  const rounds = [];
  for (let k = 0; k < n; k++) rounds.push(plans.filter((p) => p.steps.length > k).map((p) => ({ plan: p, address: p.address, symbol: p.symbol, price: p.steps[k] })));
  return rounds;
}

/** Short reason from a viem error (the decoded custom error when there is one). */
function why(e) {
  if (e instanceof ReadTimeout) return `the node did not catch up — ${e.message}`;
  let c = e;
  for (let i = 0; c && i < 8; i++) {
    if (c.data?.errorName) return c.data.errorName;
    if (c.name === 'ContractFunctionRevertedError' && c.reason) return c.reason;
    c = c.cause;
  }
  return String(e?.shortMessage ?? e?.message ?? e).split('\n')[0];
}

function log(index, msg) {
  console.log(`[basket:${index}] ${msg}`);
}

/** The second price source for a first post: CoinPaprika (update-nav.mjs's
 *  fallback source), fetched at most once per process and only when a first
 *  post is actually due — today's marks never reach it. A caller-supplied
 *  `pricesB` ({symbol: USD price}) stands in for it (tests, offline runs).
 *  A fetch failure is not an error: the first post is then skipped. */
let secondSource = null;
async function loadSecondSource(pricesB) {
  if (pricesB) return { prices: pricesB, label: 'pricesB (caller-supplied)' };
  if (secondSource) return secondSource;
  try {
    const r = await fetch('https://api.coinpaprika.com/v1/tickers?quotes=USD&limit=500');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const raw = await r.json();
    const prices = {};
    for (const c of Array.isArray(raw) ? raw : []) {
      const s = String(c.symbol || '').toUpperCase();
      const p = c.quotes?.USD?.price;
      if (s && prices[s] == null && p > 0) prices[s] = p; // first (largest) wins, as in paper-index.mjs
    }
    secondSource = { prices, label: `coinpaprika (${Object.keys(prices).length} tickers)` };
  } catch (e) {
    secondSource = { prices: {}, label: `coinpaprika unavailable (${String(e.message).split('\n')[0]})` };
  }
  return secondSource;
}

/**
 * @param {object} args
 * @param {string} args.index            qx20 | qrev | qdefi
 * @param {object|null} args.basket      the rulebook's basket block
 * @param {number} args.level            today's index level
 * @param {number} args.navBase          the level that maps to navPerShare 1.000000
 * @param {Record<string, number>} args.prices   symbol → USD price today
 * @param {string[]} args.members        today's membership (symbols)
 * @param {boolean} args.reconstituted   whether today was a reconstitution
 * @param {boolean} args.dryRun
 * @param {string} args.keeperDir        where pending-registry-{index}.json goes
 * @param {string} args.date             YYYY-MM-DD
 * @param {Record<string, number>} [args.pricesB]  optional second source for a
 *        FIRST post (symbol → USD price); CoinPaprika is fetched when absent
 */
/** The keeper key is shared by three crons and the site's desk, so two
 *  senders can race for the same nonce. viem fetches the nonce per call, so
 *  a short wait and a resend is the whole fix; anything else is rethrown. */
/** Fixed gas for every post. On 2026-09-21 the node's estimate for the second
 *  UNI band step (36,025) was exactly what the first step had used minus the
 *  slot-refresh cost, the transaction ran out of gas, waitForTransactionReceipt
 *  returned the reverted receipt without throwing, the keeper logged it as
 *  posted, and the next step then failed simulation with NavMoveTooLarge. A
 *  setNav/setRefPrice post costs under 40k (a day-band vault's first post of
 *  the day, writing both anchors, about 100k); 120k leaves the estimate out of it. */
const POST_GAS = 120_000n;

/** waitForTransactionReceipt resolves on a reverted receipt too. A reverted
 *  post must stop the run — the next band step would be computed from a state
 *  the chain never reached. Either receipt raises `chain.floor`, the block
 *  every later read and simulation of the call is made at or above. */
async function requireMined(chain, hash, what) {
  const receipt = await chain.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.blockNumber > chain.floor) chain.floor = receipt.blockNumber;
  if (receipt.status !== 'success') {
    throw new Error(`${what} reverted on chain (tx ${hash}, block ${receipt.blockNumber}, gasUsed ${receipt.gasUsed})`);
  }
  return receipt;
}

/** Where a read is made: `latest` before the call's first receipt, then a
 *  block ≥ chain.floor. Spread into the read's parameters. */
const blockNow = async (chain) => (chain.floor === 0n ? {} : { blockNumber: await blockAtLeast(chain.publicClient, chain.floor) });
const whereNow = (chain) => (chain.floor === 0n ? 'at latest' : `at a block ≥ ${chain.floor}`);

/** `readOnce(at)` once before the first receipt; after it, repeated while it
 *  fails (basket-recon.mjs readAt). */
async function readAfter(chain, what, readOnce) {
  if (chain.floor === 0n) return readOnce({});
  return (await retryRead(async () => readOnce(await blockNow(chain)), { what: `${what} ${whereNow(chain)}` })).value;
}
const readContract = (chain, params) => readAfter(chain, params.functionName, (at) => chain.publicClient.readContract({ ...params, ...at }));

/** The vault's code, repeated while the read fails or answers empty, before
 *  the first receipt as well: an empty answer must not be taken as "no day
 *  band" (basket-recon.mjs isDayBandVault). */
async function readCode(chain, address) {
  return (await retryRead(async () => {
    const code = await chain.publicClient.getCode({ address, ...await blockNow(chain) });
    if (!code || code === '0x') throw new Error('eth_getCode answered empty');
    return code;
  }, { what: `code at the vault ${address} ${whereNow(chain)}` })).value;
}

/** A simulation, at the same blocks as readAfter, repeated only while the node
 *  lacks the block: a revert is final. The node can answer eth_call at a block
 *  it lacks with null, which viem reads as success for a function that returns
 *  nothing; eth_estimateGas errors there, so it confirms that the call ran
 *  (basket-recon.mjs simulate). `params.account` is the bare address: given a
 *  local account, viem's estimate first makes requests that name no block.
 *  Once one simulation has waited out the bound, later ones get one try until
 *  one of them succeeds. */
async function simulate(chain, params) {
  const pc = chain.publicClient;
  if (chain.floor === 0n) return void await pc.simulateContract(params);
  try {
    await retryRead(async () => {
      const at = await blockNow(chain);
      await pc.simulateContract({ ...params, ...at });
      await pc.estimateContractGas({ ...params, ...at });
    }, {
      what: `simulation of ${params.functionName} ${whereNow(chain)}`,
      retryIf: (e) => notYetReason(e) != null,
      ...(chain.stalled ? { waitMs: 0 } : {}),
    });
    chain.stalled = false;
  } catch (e) {
    if (e instanceof ReadTimeout) chain.stalled = true;
    throw e;
  }
}

// sendNonceSafe: keeper/nonce-race.mjs (a nonce race is "nonce" or "replacement
// transaction underpriced"; 2026-11-16).

export async function markBasket(args) {
  const { index, basket, level, navBase, prices, members, reconstituted, dryRun, keeperDir, date, pricesB = null } = args;
  if (!basket || !basket.vault) {
    log(index, 'no basket vault in the rulebook (basket.vault is null) — chain writes skipped');
    return { skipped: 'no-vault' };
  }
  const vault = getAddress(basket.vault);
  const assets = Object.entries(basket.assets || {}).map(([symbol, v]) => ({
    symbol,
    address: getAddress(typeof v === 'string' ? v : v.address),
    decimals: typeof v === 'string' ? null : (v.decimals ?? null),
  }));
  const pk = process.env.KEEPER_PK;
  // args.clients — REHEARSAL ONLY (an anvil fork with an unlocked keeper):
  // { publicClient, wallet } replace the GIWA clients and the key.
  const injected = args.clients ?? null;
  const canWrite = !dryRun && (!!pk || !!injected?.wallet);
  if (!pk && !injected?.wallet) log(index, 'KEEPER_PK not set — computing every mark, posting none');
  else if (dryRun) log(index, 'dry run — computing every mark, posting none');

  const publicClient = injected?.publicClient ?? createPublicClient({ chain: giwaSepolia, transport: http() });
  // floor: the highest receipt block this call has seen; stalled: a simulation waited out the read bound and none has succeeded since.
  const chain = { publicClient, floor: 0n, stalled: false };
  const wallet = !canWrite
    ? null
    : injected?.wallet ?? createWalletClient({ account: privateKeyToAccount(pk), chain: giwaSepolia, transport: http() });

  const posted = { nav: [], ref: {} };
  const refused = [];

  // ---------------------------------------------------------------- (a) NAV
  const targetNav = toNav(level, navBase);
  const currentNav = await readContract(chain, { address: vault, abi: VAULT_ABI, functionName: 'navPerShare' });
  const navSteps = stepsTo(currentNav, targetNav);
  log(index, `nav: onchain ${fmt6(currentNav)} → target ${fmt6(targetNav)} (level ${level} / navBase ${navBase}); ${navSteps.length} step(s)`);
  for (const step of navSteps) {
    if (!canWrite) {
      log(index, `  would setNav(${step}) [${fmt6(step)}]`);
      continue;
    }
    const hash = await sendNonceSafe(() => wallet.writeContract({ address: vault, abi: VAULT_ABI, functionName: 'setNav', args: [step], gas: POST_GAS }));
    await requireMined(chain, hash, `setNav(${step})`);
    posted.nav.push({ nav: step.toString(), txHash: hash });
    log(index, `  setNav(${step}) [${fmt6(step)}] tx=${hash}`);
  }

  // --------------------------------------------------- the vault's registry
  // basket.assets is what the keeper can PRICE (symbol → address); the
  // registry is what the vault HOLDS. They differ from the day a new mock is
  // listed in the rulebook until its executeRegistryChange, and from a
  // finalizeRemoval until the rulebook drops the name. Only the overlap is
  // marked; everything else gets a line. Read once, before any refPrice post.
  const registryCount = Number(await readContract(chain, { address: vault, abi: VAULT_ABI, functionName: 'assetCount' }));
  const onChain = new Set();
  for (let i = 0; i < registryCount; i++) {
    onChain.add(getAddress(await readContract(chain, { address: vault, abi: VAULT_ABI, functionName: 'assets', args: [BigInt(i)] })));
  }
  const registered = assets.filter((a) => onChain.has(a.address));
  const unregistered = assets.filter((a) => !onChain.has(a.address));
  for (const a of unregistered) {
    log(index, `ref ${a.symbol}: ${a.address} is in the rulebook but not a registry asset of the vault — not posted (setRefPrice would revert NotRegistryAsset)`);
  }
  for (const addr of onChain) {
    if (!assets.some((a) => a.address === addr)) {
      log(index, `registry asset ${addr} is not in the rulebook's basket.assets — not posted (no symbol to price it by; add it to the rulebook)`);
    }
  }

  // ----------------------------------------------------- (b) reference prices
  // The vault's shape: a day-band vault (source of 2026-11-28) bands every
  // post against the day's anchor and takes the day's posts in one
  // setRefPrices; a deployed vault does neither.
  const banded = dayBandShape(await readCode(chain, vault));
  const bandBps = banded ? await readContract(chain, { address: vault, abi: DAY_BAND_ABI, functionName: 'refDayBandBps' }) : null;
  // The contract's UTC day is block.timestamp / 1 day — the chain's clock,
  // not this machine's (a rehearsal fork may be time-shifted).
  const today = banded ? (await readAfter(chain, 'chain time', (at) => publicClient.getBlock(at))).timestamp / 86_400n : null;
  if (banded) log(index, `ref: day-band vault — refDayBandBps ${bandBps} (${Number(bandBps) / 100}%), UTC day ${today}; steps ≤ ${Number(STEP_BPS) / 100}% toward the target clamped to the band; the day's posts in one setRefPrices`);

  const plans = []; // [{ symbol, address, target, steps }]
  for (const a of registered) {
    const px = prices[a.symbol];
    if (!(px > 0)) {
      log(index, `ref ${a.symbol}: no price today — not posted (fill() fails closed on staleness, exits unaffected)`);
      continue;
    }
    let decimals = a.decimals;
    if (decimals == null) {
      decimals = Number(await readContract(chain, { address: a.address, abi: ERC20_ABI, functionName: 'decimals' }));
    }
    const current = await readContract(chain, { address: vault, abi: VAULT_ABI, functionName: 'refPrice', args: [a.address] });
    if (current === 0n) {
      // FIRST post on a newly registered asset: band-free, so nothing on chain
      // bounds it. Same gate as keeper/basket-recon.mjs first-prices — the
      // mock's decimals re-read from the chain (a one-decimal slip is a 10×
      // price the band then needs ~15 posts to walk back) and a second source
      // within FIRST_PRICE_TOL — or that one post is skipped, loudly. fill()
      // fails closed (PriceUnset) until it is posted; exits are unaffected.
      // (A day-band vault commits every asset's first price at admission, so
      // its references are never 0.)
      const onchainDecimals = a.decimals == null ? decimals : Number(await readContract(chain, { address: a.address, abi: ERC20_ABI, functionName: 'decimals' }));
      if (onchainDecimals !== decimals) {
        log(index, `ref ${a.symbol}: FIRST POST SKIPPED — reference unset on chain; the rulebook says ${decimals} decimals but ${a.address} reports ${onchainDecimals}; a first price sized to the wrong decimals is off by 10× per decimal. Fix basket.assets.${a.symbol}.decimals (or let keeper/basket-recon.mjs first-prices post it from the plan)`);
        continue;
      }
      const B = await loadSecondSource(pricesB);
      const pb = B.prices[a.symbol];
      if (!(pb > 0)) {
        log(index, `ref ${a.symbol}: FIRST POST SKIPPED — reference unset on chain and no second price source for it (${B.label}); a band-free first post needs two independent sources within ${FIRST_PRICE_TOL * 100}%. keeper/basket-recon.mjs first-prices posts it from the plan's two sources`);
        continue;
      }
      const apart = Math.abs(px - pb) / px;
      if (apart > FIRST_PRICE_TOL) {
        log(index, `ref ${a.symbol}: FIRST POST SKIPPED — the two sources disagree by ${(apart * 100).toFixed(2)}% (A ${px}, B ${pb} from ${B.label}) > ${FIRST_PRICE_TOL * 100}%; not posting a band-free price on one source`);
        continue;
      }
      log(index, `ref ${a.symbol}: first post (band-free) passes the gate — ${onchainDecimals} decimals read from the mock, B ${pb} (${B.label}) is ${Math.round(apart * 10_000)} bp from A ${px}`);
    }
    const target = toRefPrice(px, decimals);
    let goal = target;
    let note = '';
    if (banded && current !== 0n) {
      const anchorRec = await readContract(chain, { address: vault, abi: DAY_BAND_ABI, functionName: 'refAnchor', args: [a.address] });
      const anchor = todaysAnchor(anchorRec, current, today);
      goal = clampToDayBand(target, anchor, bandBps);
      if (goal !== target) {
        const { lo, hi } = dayBandWindow(anchor, bandBps);
        note = `; DAY BAND: target is outside today's window [${lo}, ${hi}] around anchor ${anchor} — posting the band's edge ${goal} today, the rest on the next UTC day's run`;
      }
    }
    // An unchanged price is still re-posted: the post refreshes
    // refPriceUpdatedAt, which the v3.1 fill() guard reads.
    let steps;
    try {
      steps = current === goal ? [goal] : stepsTo(current, goal);
    } catch (e) {
      log(index, `ref ${a.symbol}: REFUSED — ${e.message}; left for today, next asset`);
      refused.push({ symbol: a.symbol, address: a.address, price: goal.toString(), reason: e.message });
      continue;
    }
    log(index, `ref ${a.symbol}: onchain ${current} → ${goal} (price ${px}, ${decimals} dec); ${steps.length} step(s)${note}`);
    plans.push({ symbol: a.symbol, address: a.address, target: goal, steps });
  }

  // Sending. A refused post leaves that one asset for the day; the others go on.
  const refuse = (p, price, reason) => {
    log(index, `  REFUSED ${p.symbol} at ${price}: ${reason} — left for today, next asset`);
    refused.push({ symbol: p.symbol, address: p.address, price: price.toString(), reason });
    (p.plan ?? p).dropped = true; // the original plan: later step rounds skip it
  };
  const postOne = async (p, price) => {
    if (!canWrite) {
      log(index, `  would setRefPrice(${p.address}, ${price})`);
      return true;
    }
    try {
      await simulate(chain, { account: wallet.account.address, address: vault, abi: VAULT_ABI, functionName: 'setRefPrice', args: [p.address, price] });
    } catch (e) {
      refuse(p, price, `simulation: ${why(e)}`);
      return false;
    }
    let hash;
    try {
      hash = await sendNonceSafe(() => wallet.writeContract({ address: vault, abi: VAULT_ABI, functionName: 'setRefPrice', args: [p.address, price], gas: POST_GAS }));
      await requireMined(chain, hash, `setRefPrice(${p.symbol}, ${price})`);
    } catch (e) {
      refuse(p, price, why(e));
      return false;
    }
    (posted.ref[p.symbol] ??= []).push({ price: price.toString(), txHash: hash });
    log(index, `  setRefPrice(${p.symbol}, ${price}) tx=${hash}`);
    return true;
  };

  if (!banded) {
    // A deployed vault: one setRefPrice per step, asset by asset.
    for (const p of plans) {
      posted.ref[p.symbol] = [];
      for (const step of p.steps) {
        if (!(await postOne(p, step))) break; // later steps would start from a state the chain never reached
      }
    }
  } else {
    for (const [k, round] of stepRounds(plans).entries()) {
      const live = round.filter((p) => !p.plan.dropped);
      if (live.length === 0) continue;
      const addrs = live.map((p) => p.address);
      const px = live.map((p) => p.price);
      const label = `setRefPrices(${live.length} asset(s)${k > 0 ? `, step round ${k + 1}` : ''})`;
      if (!canWrite) {
        log(index, `  would ${label}: ${live.map((p) => `${p.symbol}=${p.price}`).join(', ')}`);
        continue;
      }
      let ok = false;
      let reason = '';
      try {
        await simulate(chain, { account: wallet.account.address, address: vault, abi: DAY_BAND_ABI, functionName: 'setRefPrices', args: [addrs, px] });
        const hash = await sendNonceSafe(() => wallet.writeContract({
          address: vault, abi: DAY_BAND_ABI, functionName: 'setRefPrices', args: [addrs, px], gas: 100_000n + 100_000n * BigInt(live.length),
        }));
        await requireMined(chain, hash, label);
        for (const p of live) (posted.ref[p.symbol] ??= []).push({ price: p.price.toString(), txHash: hash });
        log(index, `  ${label} tx=${hash}: ${live.map((p) => `${p.symbol}=${p.price}`).join(', ')}`);
        ok = true;
      } catch (e) {
        reason = why(e);
      }
      if (!ok) {
        // One refused element reverts the whole batch. Post the round asset
        // by asset so the refused one is the only one left for today.
        log(index, `  ${label} refused (${reason}) — posting this round asset by asset`);
        for (const p of live) await postOne(p, p.price);
      }
    }
  }
  if (refused.length) log(index, `ref: ${refused.length} post(s) REFUSED today — ${refused.map((r) => `${r.symbol} (${r.reason})`).join('; ')}; ${Object.keys(posted.ref).filter((k) => posted.ref[k].length).length} asset(s) posted`);

  // -------------------------------------------- (c) registry diff on recon days
  // Against the registry, not the rulebook: a name listed in basket.assets
  // ahead of its executeRegistryChange is still an add (its address now
  // known), and a name whose removal is already executed (inRemoval — it
  // stays in the registry until auctions drain it) is no longer a remove.
  const registrySymbols = new Set(registered.map((a) => a.symbol));
  const memberSet = new Set(members);
  const adds = members.filter((s) => !registrySymbols.has(s));
  const removes = [];
  const draining = [];
  for (const a of registered) {
    if (memberSet.has(a.symbol)) continue;
    const executed = await readContract(chain, { address: vault, abi: VAULT_ABI, functionName: 'inRemoval', args: [a.address] });
    (executed ? draining : removes).push(a.symbol);
  }
  if (draining.length) {
    log(index, `registry: removal executed, draining until finalizeRemoval — ${draining.join(',')}`);
  }
  const listedAdd = (s) => unregistered.find((a) => a.symbol === s) ?? null;
  const pendingPath = path.join(keeperDir, `pending-registry-${index}.json`);
  const existing = readJson(pendingPath);
  const syms = (xs) => (xs ?? []).map((x) => x.symbol).join(',') || '—';
  const action = pendingAction(existing, fs.existsSync(pendingPath), vault, adds, removes);
  if (adds.length === 0 && removes.length === 0) {
    log(index, `registry: vault holds exactly today's ${members.length} members — no change pending`);
    if (fs.existsSync(pendingPath)) {
      log(index, `  (${path.basename(pendingPath)} still exists from an earlier run — remove it once executed)`);
    }
  } else if (!reconstituted) {
    log(index, `registry: membership differs from the vault (adds ${adds.join(',') || '—'}; removes ${removes.join(',') || '—'}) but today is not a reconstitution — nothing written`);
  } else if (action === 'same') {
    // The workflow commits this file, and a person fills its decisionSha256
    // before announcing. Rewriting it on every run (the qX20 leg passes
    // reconstituted=true daily) would reset that field and the date.
    log(index, `registry: RECONSTITUTION — adds ${adds.join(',') || '—'}; removes ${removes.join(',') || '—'} → ${path.basename(pendingPath)} (dated ${existing.date ?? 'undated'}) already lists this change — kept as it is`);
    for (const c of existing.calls ?? []) log(index, `  would call: ${c}`);
    for (const x of existing.adds ?? []) {
      if (!x.address && listedAdd(x.symbol)) log(index, `  (${x.symbol}: address now listed in the rulebook, ${listedAdd(x.symbol).address} — fill it into the file)`);
    }
  } else if (action === 'decided') {
    // A decided work order is frozen: a person filled its decisionSha256, the
    // tuple may already be announced on chain, and the workflow commits this
    // file to public main. Sha filled ⇒ never rewritten, whatever today's diff
    // says; only a never-decided order may be replaced (the branch below).
    log(index, `registry: RECONSTITUTION — ${path.basename(pendingPath)} is a DECIDED work order (decisionSha256 ${existing.decisionSha256}; adds ${syms(existing.adds)}; removes ${syms(existing.removes)}${existing.vault !== vault ? `; vault ${existing.vault}` : ''}) but today's diff is adds ${adds.join(',') || '—'}; removes ${removes.join(',') || '—'} — NOT rewritten; resolve by hand (rulebook not yet listing an executed add? membership moved again after the decision?)`);
  } else if (action === 'not-json') {
    log(index, `registry: RECONSTITUTION — ${path.basename(pendingPath)} exists but is not JSON — NOT overwritten; today's diff is adds ${adds.join(',') || '—'}; removes ${removes.join(',') || '—'}; fix or remove the file by hand`);
  } else {
    const pending = {
      index,
      date,
      vault,
      chainId: 91342,
      adds: adds.map((s) => (listedAdd(s)
        ? { symbol: s, address: listedAdd(s).address, note: 'listed in the rulebook, not yet a registry asset — announce, then execute on day 7' }
        : { symbol: s, address: null, note: 'deploy a MockConstituent for this name first (testnet) — address unknown until then' })),
      removes: removes.map((s) => ({ symbol: s, address: assets.find((a) => a.symbol === s).address })),
      decisionSha256: null,
      decisionFile: `trackrecord/decisions/${date}-${index}-reconstitution.md (to be written, then anchored with scripts/anchor-decision.mjs; its sha256 replaces this null)`,
      calls: [
        `announceRegistryChange(adds=[${adds.map((s) => listedAdd(s)?.address ?? '<new mock address>').join(', ')}], removes=[${removes.map((s) => assets.find((a) => a.symbol === s).address).join(', ')}], decisionSha256=<sha256 of the anchored decision>)  — owner, day 0; a vault built from the hardened source (priced-adds) also takes addRefPrices, each add's first reference, and adds and removes in ascending address order — keeper/basket-plan.mjs writes the tuple for the vault's shape`,
        'executeRegistryChange(same adds, removes, decisionSha256)  — anyone, day 7 or later',
        ...removes.map((s) => `openAuction(sell=${s}, buy=<a member>, amount=<balance>, duration=<short>) … until balance is 0, then finalizeRemoval(${s})  — keeper; not implemented in this keeper`),
        ...adds.map((s) => `openAuction(sell=<an overweight member>, buy=${s}, …) after execute and a first setRefPrice(${s})  — keeper; not implemented in this keeper`),
      ],
      note: 'The 7-day announcement delay means the vault lags the index by at least a week at every reconstitution; the paper record does not wait. See docs/paper-index.md "Basket marking".',
    };
    fs.writeFileSync(pendingPath, JSON.stringify(pending, null, 2) + '\n');
    log(index, `registry: RECONSTITUTION — adds ${adds.join(',') || '—'}; removes ${removes.join(',') || '—'} → wrote ${path.basename(pendingPath)}`);
    for (const c of pending.calls) log(index, `  would call: ${c}`);
  }

  // A refused post is reported as a failed run — but only now, after every
  // other asset was posted and the registry diff was done, so one refused
  // asset never leaves the others unposted.
  if (refused.length) {
    const e = new Error(`basket ${index}: ${refused.length} reference post(s) refused — ${refused.map((r) => `${r.symbol} (${r.reason})`).join('; ')}; ${Object.values(posted.ref).filter((x) => x.length).length} other asset(s) posted`);
    e.result = { posted, refused };
    throw e;
  }
  return { skipped: canWrite ? null : 'no-key-or-dry-run', posted, refused, adds, removes, dayBand: banded ? Number(bandBps) : null };
}

function fmt6(v) {
  return (Number(BigInt(v)) / 1e6).toFixed(6);
}

/** The parsed file, or null when it is absent or not JSON. */
function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/** Whether a pending-registry file describes this exact change: same vault,
 *  same add symbols, same remove symbols (order ignored). Exported for tests. */
export function sameChange(pending, vault, adds, removes) {
  if (!pending || pending.vault !== vault) return false;
  const same = (xs, ys) => xs.length === ys.length && [...xs].sort().join() === [...ys].sort().join();
  return same((pending.adds ?? []).map((x) => x.symbol), adds) && same((pending.removes ?? []).map((x) => x.symbol), removes);
}

/** What part (c) does with the pending-registry file on a reconstitution day
 *  whose diff is (adds, removes), given the parsed file (`existing`, null when
 *  absent or not JSON) and whether a file is there at all:
 *    'same'     — it already lists this change: kept as it is;
 *    'decided'  — its decisionSha256 is filled: a person decided and the
 *                 tuple may be announced on chain — never rewritten;
 *    'not-json' — a file exists that does not parse — never overwritten;
 *    'write'    — no file, or a never-decided order for a different change,
 *                 which is replaced by today's.
 *  Exported for tests. */
export function pendingAction(existing, fileExists, vault, adds, removes) {
  if (sameChange(existing, vault, adds, removes)) return 'same';
  if (existing && existing.decisionSha256) return 'decided';
  if (fileExists && existing === null) return 'not-json';
  return 'write';
}
