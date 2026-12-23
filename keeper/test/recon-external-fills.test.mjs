/**
 * keeper/basket-recon.mjs with other bidders on the vault (decided
 * 2026-10-13: accept fills by others; re-post both references when an
 * auction opens). Against keeper/test/fake-chain.mjs — no network, no key.
 *
 *   node --test keeper/test/recon-external-fills.test.mjs
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAddress, keccak256, toHex } from 'viem';
import { savePlan, loadPlan, toRefPrice, readVault } from '../basket-plan.mjs';
import { runTrade, reconcileSession, fillHalt, ourBidders, curveFactorAt, lossAtCurrentRef, assetsWithoutLossAnchor, stageAuctions, GAS } from '../basket-recon.mjs';
import { FakeChain } from './fake-chain.mjs';
import { ownClock } from './own-clock.mjs';

const V = getAddress('0x88d3b5f638fe0d331797c612a5496bd8f0491fd4');
const OWNER = getAddress('0x8c23d05ea268a9c183ee033cf07cfec38d0f7902');
const EXT = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8'); // another bidder
const AAA = getAddress('0x1111111111111111111111111111111111111111');
const BBB = getAddress('0x2222222222222222222222222222222222222222');
const CRV = getAddress('0x0581ba8a63d787b4a39ed898445b1bfdde84bdf6');
const ASTER = getAddress('0xf96360330e54e861b4b95faa023a77daddcf6511');
const SHA = 'ab'.repeat(32);
const U = 10n ** 8n; // one token at 8 decimals
const REF_AAA = toRefPrice(10, 8);
const REF_BBB = toRefPrice(2, 8);
const REF_CRV = toRefPrice(0.5, 8);
const REF_ASTER = toRefPrice(1.2, 8);
const lc = (a) => a.toLowerCase();

let dir;
beforeEach((t) => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recon-ext-'));
  ownClock(t.mock); // the tool's own bound of 30 s, in waits that take no real time
});

function newChain() {
  const c = new FakeChain({
    vault: V, owner: OWNER,
    assets: [
      { address: AAA, symbol: 'mAAA', decimals: 8, balance: 1_000n * U, ref: REF_AAA, registry: true },
      { address: BBB, symbol: 'mBBB', decimals: 8, balance: 5_000n * U, ref: REF_BBB, registry: true },
      { address: CRV, symbol: 'mCRV', decimals: 8, balance: 4_000n * U, ref: REF_CRV, registry: true },
      { address: ASTER, symbol: 'mASTER', decimals: 8, balance: 0n },
    ],
  });
  c.head.state.biddingOpen = true; // anyone may fill (bidding is open on this vault)
  c.strictRefAge = true; // fills revert RefPriceStale past maxRefAge, as on the contract
  for (const t of [AAA, BBB, CRV, ASTER]) {
    c.head.state.balances[lc(t)][lc(OWNER)] = 10n ** 15n;
    c.head.state.balances[lc(t)][lc(EXT)] = 10n ** 15n;
  }
  return c;
}

function basePlan(chain) {
  return {
    index: 'qdefi', date: new Date().toISOString().slice(0, 10), chainId: 91342, vault: V,
    block: { number: chain.head.number.toString(), timestamp: chain.head.timestamp.toString() },
    registry: [
      { symbol: 'AAA', address: AAA, planRefPrice: REF_AAA.toString() },
      { symbol: 'BBB', address: BBB, planRefPrice: REF_BBB.toString() },
      { symbol: 'CRV', address: CRV, planRefPrice: REF_CRV.toString(), inRemoval: false },
    ],
    adds: [{ symbol: 'ASTER', address: ASTER, decimals: 8, priceA: 1.2, priceB: 1.205, disagreementBps: 42, firstRefPrice: REF_ASTER.toString() }],
    removes: [{ symbol: 'CRV', address: CRV, balance: (4_000n * U).toString() }],
    announceTuple: { adds: [ASTER], removes: [CRV], decisionSha256: `0x${SHA}` },
    announce: null, decisionSha256: SHA, notes: [], trades: [], fills: [], finalize: [], firstPrices: [], targets: [],
    policy: { duration: 1800, minTradeUsd: 1, tolerancePoints: 5 },
  };
}

function ctxFor(chain, planFile, { live = true, opts = {} } = {}) {
  const reader = chain.reader();
  const wallet = chain.wallet(OWNER);
  const lines = [];
  return {
    o: { index: 'qdefi', stage: 'test', allowPlanDate: true, fill: 'fair', fairWindowBps: 10, firstPriceTol: 0.02, refDriftTol: 0.05, warp: true, faucet: true, maxFaucetCalls: 60, maxRounds: 3, ...opts },
    log: (m) => lines.push(m), lines,
    plan: loadPlan(planFile), planFile, reader, pc: reader.publicClient, devNode: true,
    keeperAddr: OWNER, keeperWallet: wallet, bidderAddr: OWNER, bidderWallet: wallet, live, hook: null,
    pendingThisRun: new Set(), floor: 0n, receipts: new Map(), events: null,
  };
}

/** Announced, executed (ASTER in, CRV in removal) and ASTER's first price posted. */
async function priced(chain) {
  const t = basePlan(chain).announceTuple;
  chain.send(OWNER, { address: V, functionName: 'announceRegistryChange', args: [t.adds, t.removes, t.decisionSha256] });
  chain.timeOffset = chain.head.state.registryDelay + 10n;
  chain.mine();
  const pend = chain.head.state.pending;
  chain.send(OWNER, { address: V, functionName: 'executeRegistryChange', args: [t.adds, t.removes, t.decisionSha256] });
  chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [ASTER, REF_ASTER] });
  return pend;
}
function planOn(chain, pend, trades, name = 'plan.json') {
  const f = path.join(dir, name);
  const p = basePlan(chain);
  savePlan(f, { ...p, announce: { pendingHash: pend, tuple: p.announceTuple }, trades });
  return f;
}
const T1 = { seq: 1, sell: 'AAA', sellAddress: AAA, buy: 'ASTER', buyAddress: ASTER, sellAmount: (100n * U).toString(), duration: 1800, drain: false };
const T2 = { seq: 2, sell: 'CRV', sellAddress: CRV, buy: 'BBB', buyAddress: BBB, sellAmount: (4_000n * U).toString(), duration: 1800, drain: true };

const lastId = (chain) => BigInt(chain.head.state.auctions.length - 1);
const fillBy = (chain, from, id, take) => chain.send(from, { address: V, functionName: 'fill', args: [id, take] });
const calls = (chain, n0) => chain.sent.slice(n0).map((s) => `${s.functionName}${s.functionName === 'fill' ? (s.from === EXT ? '@ext' : '@ours') : ''}`);
const isRefused = (e) => e?.constructor?.name === 'Refused';

/** Our signer's wallet, with another bidder acting once right after our first `fnName` is mined. */
function afterOurs(chain, ctx, fnName, act) {
  const base = chain.wallet(OWNER);
  let done = false;
  const w = { account: base.account, async writeContract(req) { const h = await base.writeContract(req); if (!done && req.functionName === fnName) { done = true; await act(req); } return h; } };
  ctx.keeperWallet = w;
  ctx.bidderWallet = w;
}

/** A fill the contract could not have made (a node or indexer fault): the
 *  state and an AuctionFilled log, mined `dt` seconds after the head. */
function forgeFill(chain, { id, bidder, take, pay, loss = 0n, dt = 1n }) {
  const hash = keccak256(toHex(`forged-${chain.logs.length}-${id}`));
  const { blk } = chain.mine((st) => {
    const u = st.auctions[Number(id)];
    u.remaining -= take; if (u.remaining === 0n) u.open = false;
    st.balances[lc(u.sell)][lc(V)] -= take;
    st.balances[lc(u.buy)][lc(V)] = (st.balances[lc(u.buy)][lc(V)] ?? 0n) + pay;
  }, { dt });
  const l = { ...chain.log('AuctionFilled', { id, bidder, sellTaken: take, buyPaid: pay, lossAtRef: loss }), blockNumber: blk.number, transactionHash: hash, logIndex: chain.logs.length, blockHash: keccak256(toHex(`b${blk.number}`)), transactionIndex: 0, removed: false };
  chain.logs.push(l);
  blk.txs.push(hash);
  chain.receipts.set(lc(hash), { transactionHash: hash, blockNumber: blk.number, status: 'success', gasUsed: 1n, logs: [l], from: bidder, to: V });
  chain.txs.set(lc(hash), { hash, from: bidder, to: V, blockNumber: blk.number });
  return hash;
}

// ================================================ an external fill first
test('external fill first: another bidder takes the whole auction right after the open — recorded external with its bidder, our fill is not sent, no HALT at a factor (~10,200) outside our fair window; a drain then finalizes at once', async () => {
  for (const T of [T1, T2]) {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1, T2], `plan-${T.seq}.json`);
    const ctx = ctxFor(chain, f);
    afterOurs(chain, ctx, 'openAuction', () => { const id = lastId(chain); fillBy(chain, EXT, id, chain.head.state.auctions[Number(id)].remaining); });
    const n0 = chain.sent.length;
    const amount = T.drain ? 4_000n * U : 100n * U;
    const rec = await runTrade(ctx, await readVault(ctx.reader, V), T, 1);
    assert.deepEqual(calls(chain, n0), ['setRefPrice', 'setRefPrice', 'openAuction', 'fill@ext', ...(T.drain ? ['finalizeRemoval'] : [])], `${T.sell}: no re-post and no fill of ours after the auction closed`);
    const extTx = chain.sent[n0 + 3];
    assert.equal(chain.receipts.get(lc(extTx.hash)).status, 'success', 'the other bidder could fill in the first block: both references were fresh');
    const p = loadPlan(f);
    assert.equal(p.fills.length, 1);
    const r = p.fills[0];
    assert.deepEqual([r.seq, r.round, r.bidder, r.external, r.adopted, r.policy, r.sellTaken, r.lossAtRef, r.fillTx, r.openTx], [T.seq, 1, EXT, true, true, 'external', amount.toString(), '0', extTx.hash, chain.sent[n0 + 2].hash]);
    assert.equal(r.factorBps, 10_200, 'one second in: the top of the curve, a gift to holders');
    assert.equal(typeof r.logIndex, 'number');
    assert.equal(rec.fillTx, extTx.hash, 'runTrade returns the other bidder\'s fill');
    if (T.drain) assert.deepEqual(p.finalize.map((x) => x.symbol), ['CRV']);
    assert.equal(chain.head.state.auctions[Number(lastId(chain))].open, false);
  }
});

// ================================================ a partial external fill
test('partial external fill: another bidder takes 30 of 100 after the open; our fill at the fair point takes the 70 left (sellRemaining), both recorded under #1, the sum is the auction; a re-run records nothing again', async () => {
  const chain = newChain();
  const pend = await priced(chain);
  const f = planOn(chain, pend, [T1]);
  const ctx = ctxFor(chain, f);
  afterOurs(chain, ctx, 'openAuction', () => fillBy(chain, EXT, lastId(chain), 30n * U));
  const n0 = chain.sent.length;
  const v = await readVault(ctx.reader, V);
  const rec = await runTrade(ctx, v, T1, 1);
  assert.deepEqual(calls(chain, n0), ['setRefPrice', 'setRefPrice', 'openAuction', 'fill@ext', 'setRefPrice', 'setRefPrice', 'fill@ours']);
  const id = lastId(chain);
  assert.deepEqual(chain.sent.at(-1).args, [id, 70n * U], 'ours takes what the auction has left, not the planned 100');
  const p = loadPlan(f);
  assert.deepEqual(p.fills.map((x) => [x.seq, x.round, x.bidder, x.external, x.sellTaken]), [[1, 1, EXT, true, (30n * U).toString()], [1, 1, OWNER, false, (70n * U).toString()]]);
  const ours = p.fills[1];
  assert.equal(ours.policy, 'fair');
  assert.ok(ours.factorBps >= 10_000 && ours.factorBps <= 10_010, `ours inside the fair window (${ours.factorBps})`);
  assert.equal(ours.auctionAmount, (100n * U).toString());
  assert.equal(typeof ours.logIndex, 'number');
  assert.equal(rec.fillTx, ours.fillTx);
  assert.equal(p.fills.reduce((s, x) => s + BigInt(x.sellTaken), 0n), 100n * U);
  assert.equal(chain.head.state.auctions[Number(id)].open, false, 'closed by our fill: no cancel needed');
  assert.ok(!calls(chain, n0).includes('cancelAuction'));
  // A re-run's reconciliation knows both fills (transaction and log index).
  const again = ctxFor(chain, f);
  await reconcileSession(again, await readVault(again.reader, V), { halt: true });
  assert.equal(loadPlan(f).fills.length, 2);
});

test('partial external fill in the race: another bidder fills between our read and our fill — a mined revert (CapExceeded) is read again and the rest filled; a refused simulation (AuctionClosed) ends the trade as done', async () => {
  // (a) the other fill lands in the block before ours: ours reverts on chain.
  {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const ctx = ctxFor(chain, f);
    const base = chain.wallet(OWNER);
    let raced = false;
    ctx.bidderWallet = { account: base.account, async writeContract(req) { if (req.functionName === 'fill' && !raced) { raced = true; fillBy(chain, EXT, req.args[0], 40n * U); } return base.writeContract(req); } };
    const n0 = chain.sent.length;
    await runTrade(ctx, await readVault(ctx.reader, V), T1, 1);
    assert.deepEqual(calls(chain, n0), ['setRefPrice', 'setRefPrice', 'openAuction', 'setRefPrice', 'setRefPrice', 'fill@ext', 'fill@ours', 'fill@ours'], 'no further re-posts after the race');
    const [lost, won] = chain.sent.slice(-2);
    assert.equal(chain.receipts.get(lc(lost.hash)).status, 'reverted');
    assert.deepEqual(won.args.map(String), [String(lastId(chain)), String(60n * U)]);
    const p = loadPlan(f);
    assert.equal(p.sent.find((s) => s.hash === lost.hash).status, 'reverted', 'the lost fill stays in "sent" as reverted');
    assert.deepEqual(p.fills.map((x) => [x.bidder, x.external, x.sellTaken]), [[EXT, true, (40n * U).toString()], [OWNER, false, (60n * U).toString()]]);
  }
  // (b) the other bidder takes everything just before our simulation: refused AuctionClosed, then done.
  {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const ctx = ctxFor(chain, f);
    const orig = ctx.pc.simulateContract;
    let raced = false;
    ctx.pc.simulateContract = async (p) => {
      if (p.functionName === 'fill' && !raced) {
        raced = true;
        fillBy(chain, EXT, p.args[0], chain.head.state.auctions[Number(p.args[0])].remaining);
        return orig({ ...p, blockNumber: chain.head.number }); // the node that answers has the other fill
      }
      return orig(p);
    };
    const n0 = chain.sent.length;
    const rec = await runTrade(ctx, await readVault(ctx.reader, V), T1, 1);
    assert.deepEqual(calls(chain, n0), ['setRefPrice', 'setRefPrice', 'openAuction', 'setRefPrice', 'setRefPrice', 'fill@ext'], 'ours is never sent');
    assert.ok(ctx.lines.some((l) => /another bidder filled auction \d+ before our fill landed \(.*AuctionClosed/.test(l)));
    const p = loadPlan(f);
    assert.deepEqual(p.fills.map((x) => [x.seq, x.bidder, x.external, x.sellTaken]), [[1, EXT, true, (100n * U).toString()]]);
    assert.equal(rec.fillTx, p.fills[0].fillTx);
  }
});

// ================================================ off the curve: HALT stays
test('curve: an external fill below fair but on the curve (9,950 bp, lossAtRef > 0) is recorded without a HALT; one off the curve (past the duration) or a loss booked at or above fair HALTs after it is recorded (during our trade: and after our auction is cancelled)', async () => {
  // (a) a re-run finds another bidder's late fill: on the curve — recorded, no HALT.
  {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [AAA, REF_AAA] }); // the earlier run's re-posts at the open
    chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [ASTER, REF_ASTER] });
    chain.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, ASTER, 100n * U, 1800n] });
    chain.timeOffset = 1499n;
    fillBy(chain, EXT, lastId(chain), 100n * U); // 1,500 s of 1,800: 10200 − ⌊300·1500/1800⌋ = 9950
    const ctx = ctxFor(chain, f);
    const seqs = await reconcileSession(ctx, await readVault(ctx.reader, V), { cancelOrphans: true, halt: true });
    assert.deepEqual([...seqs], [1], 'planned #1 is done: not traded again');
    const r = loadPlan(f).fills[0];
    assert.deepEqual([r.seq, r.external, r.bidder, r.factorBps, r.policy], [1, true, EXT, 9_950, 'external']);
    assert.ok(BigInt(r.lossAtRef) > 0n, 'below fair: a loss at reference, bounded by the curve floor');
    assert.equal(fillHalt({ ...r, external: false }, { v: { premiumBps: 200n, maxFillLossBps: 100n }, o: ctx.o, planned: true })?.startsWith('HALT: adopted fill'), true, 'the same fill by our own bidder still HALTs under --fill fair');
  }
  // (b) a fill recorded past the auction's duration (the contract reverts AuctionExpired there): off the curve.
  {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    chain.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, ASTER, 100n * U, 1800n] });
    const forged = forgeFill(chain, { id: lastId(chain), bidder: EXT, take: 100n * U, pay: (100n * U * REF_AAA) / REF_ASTER, dt: 1_900n });
    const ctx = ctxFor(chain, f);
    await assert.rejects(reconcileSession(ctx, await readVault(ctx.reader, V), { halt: true }), new RegExp(`HALT: external fill ${forged} by ${EXT} \\(auction 0\\) at factor 9884, off the contract's curve \\[9900, 10200\\]`));
    assert.equal(loadPlan(f).fills[0].fillTx, forged, 'recorded before the HALT');
  }
  // (c) during our trade: another bidder's fill with a loss at a factor ≥ 10,000 (the contract books none there) — HALT before ours is sent.
  {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const ctx = ctxFor(chain, f);
    let forged = null;
    ctx.hook = async (point, info) => { if (point === 'before-fill' && !forged) forged = forgeFill(chain, { id: info.auctionId, bidder: EXT, take: 50n * U, pay: (50n * U * REF_AAA) / REF_ASTER, loss: 123n }); };
    const n0 = chain.sent.length;
    await assert.rejects(runTrade(ctx, await readVault(ctx.reader, V), T1, 1), /HALT: external fill .* booked lossAtRef 123 at factor 100\d\d .*; auction 0 is cancelled$/);
    assert.ok(!calls(chain, n0).includes('fill@ours'), 'our fill is not sent after the HALT');
    assert.equal(calls(chain, n0).at(-1), 'cancelAuction', 'the auction is cancelled before the run stops');
    assert.equal(chain.sent.at(-1).gas, GAS.openAuction, 'cancelAuction is sent with the limit of openAuction');
    const u = chain.head.state.auctions[Number(lastId(chain))];
    assert.deepEqual([u.open, u.remaining], [false, 50n * U], 'no one can fill the rest while the run is stopped');
    const p = loadPlan(f);
    assert.deepEqual(p.fills.map((x) => [x.fillTx, x.external]), [[forged, true]], 'recorded before the HALT');
    assert.ok(p.sent.some((s) => /cancel auction \d+ before the HALT/.test(s.what)));
  }
  // The curve itself, as the contract computes it — and a fill 1 s past the
  // end, which still computes to the floor but which the contract reverts.
  const v = { premiumBps: 200n, maxFillLossBps: 100n };
  assert.deepEqual([curveFactorAt(v, 0, 1800), curveFactorAt(v, 1200, 1800), curveFactorAt(v, 1800, 1800), curveFactorAt(v, 1801, 1800), curveFactorAt(v, 1806, 1800)], [10_200, 10_000, 9_900, 9_900, 9_899]);
  const late = { fillTx: '0xf', bidder: EXT, auctionId: '0', external: true, factorBps: 9_900, elapsed: 1801, lossAtRef: '5' };
  assert.equal(fillHalt({ ...late, elapsed: 1800 }, { v, o: { fill: 'fair', fairWindowBps: 10 }, planned: true, duration: 1800n }), null, 'the last second is on the curve');
  assert.match(fillHalt(late, { v, o: { fill: 'fair', fairWindowBps: 10 }, planned: true, duration: 1800n }), /at 1801 s of a 1800 s auction, off the contract's curve/);
});

// ================================================ re-post at the open
test('re-post at the open: both legs re-posted at their chain values right before an auction that waits for its fair point — a reference older than maxRefAge at the start is fresh from the open block on; the pre-fill re-posts stay', async () => {
  const chain = newChain();
  const pend = await priced(chain);
  const f = planOn(chain, pend, [T1]);
  const st0 = chain.head.state;
  assert.ok(chain.head.timestamp - st0.refAt[lc(AAA)] > st0.maxRefAge, 'AAA\'s reference is stale when the trade starts');
  const ctx = ctxFor(chain, f);
  const n0 = chain.sent.length;
  await runTrade(ctx, await readVault(ctx.reader, V), T1, 1);
  const sent = chain.sent.slice(n0);
  assert.deepEqual(sent.map((s) => s.functionName), ['setRefPrice', 'setRefPrice', 'openAuction', 'setRefPrice', 'setRefPrice', 'fill']);
  assert.deepEqual([sent[0].args, sent[1].args], [[AAA, REF_AAA], [ASTER, REF_ASTER]], 'the values already on chain: nothing moves');
  assert.deepEqual([sent[3].args, sent[4].args], [[AAA, REF_AAA], [ASTER, REF_ASTER]], 'and again before our fill');
  const openBlk = chain.receipts.get(lc(sent[2].hash)).blockNumber;
  const at = chain.block(openBlk);
  for (const a of [AAA, ASTER]) assert.ok(at.timestamp - at.state.refAt[lc(a)] <= 2n, `${a}: re-posted within 2 s of the open`);
  // From the open block on, a fill by anyone passes the staleness check.
  const id = BigInt(chain.state(openBlk).auctions.length - 1);
  await chain.client().simulateContract({ address: V, functionName: 'fill', args: [id, 1n], account: EXT, blockNumber: openBlk });
  // Before this change the auction opened on the day's mark: unfillable until our pre-fill re-posts, ~1,166 s later.
  const before = newChain();
  await priced(before);
  before.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, ASTER, 100n * U, 1800n] });
  await assert.rejects(before.client().simulateContract({ address: V, functionName: 'fill', args: [lastId(before), 1n], account: EXT }), /RefPriceStale/);
});

test('re-post at the open: a reference moved after the trade read it is REFUSED before anything is opened; --fill open (filled at once) keeps its one pair of re-posts right after the open; a dry run lists the two re-posts before the open', async () => {
  // (a) another keeper run marks AAA between the trade's read and the open.
  {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const ctx = ctxFor(chain, f);
    const orig = ctx.pc.multicall;
    let moved = false;
    ctx.pc.multicall = async (args) => {
      if (!moved && args.contracts.some((c) => c.functionName === 'allowance')) { moved = true; chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [AAA, REF_AAA + REF_AAA / 1000n] }); }
      return orig(args);
    };
    const n0 = chain.sent.length;
    await assert.rejects(runTrade(ctx, await readVault(ctx.reader, V), T1, 1), (e) => isRefused(e) && /reference moved during the session \(AAA/.test(e.message));
    assert.deepEqual(chain.sent.slice(n0).map((s) => s.functionName), ['setRefPrice'], 'only the other run\'s mark: no re-post, no open');
  }
  // (b) --fill open: no wait, so no separate re-posts before the open.
  {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const ctx = ctxFor(chain, f, { opts: { fill: 'open' } });
    const n0 = chain.sent.length;
    await runTrade(ctx, await readVault(ctx.reader, V), T1, 1);
    assert.deepEqual(chain.sent.slice(n0).map((s) => s.functionName), ['openAuction', 'setRefPrice', 'setRefPrice', 'fill']);
  }
  // (c) dry run: simulated and printed in order, nothing sent.
  {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const dry = ctxFor(chain, f, { live: false });
    const n0 = chain.sent.length;
    await runTrade(dry, await readVault(dry.reader, V), T1, 1);
    const at = (re) => dry.lines.findIndex((l) => re.test(l));
    const [a, b, o] = [at(/would re-post AAA at the open \(same value\)/), at(/would re-post ASTER at the open \(same value\)/), at(/would open auction #1/)];
    assert.ok(a >= 0 && a < b && b < o, `order: ${a}, ${b}, ${o}`);
    assert.equal(chain.sent.length, n0);
  }
});

// ================================================ who is ours
test('ourBidders: this run\'s bidder and keeper, the vault\'s roles, every fill sender in "sent" and every bidder of our own fills — not an adopted or external fill\'s bidder', () => {
  const B2 = getAddress('0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc');
  const B3 = getAddress('0x90f79bf6eb2c4f870365e785982e1f101e93b906');
  const ctx = {
    bidderAddr: OWNER, keeperAddr: OWNER,
    plan: {
      sent: [{ what: 'fill #3 (auction 9)', from: B2 }, { what: 're-post AAA (same value)', from: EXT }],
      fills: [{ bidder: B3, policy: 'fair' }, { bidder: EXT, adopted: true, external: true }, { bidder: getAddress('0x15d34aaf54267db7d7c367839aaf71a00a2c6a65'), adopted: true }],
    },
  };
  const s = ourBidders(ctx, { owner: OWNER, keeper: OWNER });
  assert.deepEqual([...s].sort(), [OWNER, B2, B3].sort());
});

// ================================================ a fill between our read and our cancel
test('missed fair window: another bidder fills between our read and our cancel — the auction is read again after the cancel and their fill recorded; all taken → the trade is done (no reopen); part taken → only the rest is reopened', async () => {
  for (const extTake of [100n * U, 30n * U]) {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1], `plan-${extTake}.json`);
    const ctx = ctxFor(chain, f);
    // The fill-time read lands past the fair window (400 s late) once.
    let late = false;
    ctx.hook = async (point) => { if (point === 'before-fill' && !late) { late = true; chain.timeOffset = 400n; chain.mine(); } };
    // The other bidder's fill is mined right before our cancel.
    const base = chain.wallet(OWNER);
    let raced = false;
    const w = { account: base.account, async writeContract(req) { if (req.functionName === 'cancelAuction' && !raced) { raced = true; fillBy(chain, EXT, req.args[0], extTake); } return base.writeContract(req); } };
    ctx.keeperWallet = w;
    ctx.bidderWallet = w;
    const n0 = chain.sent.length;
    const rec = await runTrade(ctx, await readVault(ctx.reader, V), T1, 1);
    const firstId = BigInt(chain.state(chain.receipts.get(lc(chain.sent[n0 + 2].hash)).blockNumber).auctions.length - 1);
    const p = loadPlan(f);
    assert.equal(chain.head.state.balances[lc(AAA)][lc(V)], 900n * U, `the vault sold the planned 100 AAA, not more (other bidder took ${extTake / U})`);
    assert.equal(p.fills.reduce((s, x) => s + BigInt(x.sellTaken), 0n), 100n * U, 'every fill of the trade is recorded');
    const ext = p.fills.find((x) => x.external);
    assert.deepEqual([ext.seq, ext.round, ext.bidder, ext.auctionId, ext.sellTaken], [1, 1, EXT, firstId.toString(), extTake.toString()]);
    assert.ok(ext.factorBps >= 9_900 && ext.factorBps < 10_000, `below fair, on the curve (${ext.factorBps})`);
    if (extTake === 100n * U) {
      assert.deepEqual(calls(chain, n0), ['setRefPrice', 'setRefPrice', 'openAuction', 'setRefPrice', 'setRefPrice', 'fill@ext', 'cancelAuction'], 'nothing reopened');
      assert.equal(p.fills.length, 1);
      assert.equal(rec.fillTx, ext.fillTx, 'runTrade returns the other bidder\'s fill');
      assert.ok(ctx.lines.some((l) => /filled entirely by other bidder\(s\) before our cancel/.test(l)));
    } else {
      assert.deepEqual(calls(chain, n0), ['setRefPrice', 'setRefPrice', 'openAuction', 'setRefPrice', 'setRefPrice', 'fill@ext', 'cancelAuction', 'setRefPrice', 'setRefPrice', 'openAuction', 'setRefPrice', 'setRefPrice', 'fill@ours']);
      const reopen = chain.sent.filter((s) => s.functionName === 'openAuction').at(-1);
      assert.deepEqual(reopen.args, [AAA, ASTER, 70n * U, 1800n], 'the reopened auction sells what the first one had left at the cancel');
      const ours = p.fills.find((x) => !x.external);
      assert.deepEqual([ours.seq, ours.round, ours.sellTaken], [1, 1, (70n * U).toString()]);
      assert.equal(rec.fillTx, ours.fillTx);
    }
  }
});

// ================================================ the race read at the simulation's block
test('race on a lagging node: our fill is refused (CapExceeded) at a block that has the other fill while the next node answers one block behind — the auction is read at the simulation\'s block, so the race is seen and the rest filled', async () => {
  const chain = newChain();
  const pend = await priced(chain);
  const f = planOn(chain, pend, [T1]);
  const ctx = ctxFor(chain, f);
  const origRead = ctx.pc.readContract;
  const origSim = ctx.pc.simulateContract;
  let filledExt = false;
  let armed = false;
  // The other bidder fills 40 right after our last read before the fill (the factor).
  ctx.pc.readContract = async (c) => {
    const out = await origRead(c);
    if (c.functionName === 'curveFactorBps' && !filledExt) { filledExt = true; fillBy(chain, EXT, c.args[0], 40n * U); }
    return out;
  };
  // Our simulation sees it and is refused, with the gas limit and without; the reads after the second are answered by a node one block behind.
  ctx.pc.simulateContract = async (p) => {
    try { return await origSim(p); } catch (e) {
      if (p.functionName === 'fill' && p.gas == null && !armed) { armed = true; chain.lagModes = ['stale']; chain.lagNow(2); }
      throw e;
    }
  };
  const n0 = chain.sent.length;
  await runTrade(ctx, await readVault(ctx.reader, V), T1, 1);
  assert.ok(armed, 'our simulation was refused');
  assert.deepEqual(calls(chain, n0), ['setRefPrice', 'setRefPrice', 'openAuction', 'setRefPrice', 'setRefPrice', 'fill@ext', 'fill@ours']);
  assert.ok(ctx.lines.some((l) => /another bidder filled auction \d+ before our fill landed \(.*CapExceeded/.test(l)));
  assert.deepEqual(chain.sent.at(-1).args, [lastId(chain), 60n * U]);
  const p = loadPlan(f);
  assert.deepEqual(p.fills.map((x) => [x.bidder, x.external, x.sellTaken]), [[EXT, true, (40n * U).toString()], [OWNER, false, (60n * U).toString()]]);
});

// ================================================ a re-run: a second fill of one auction keeps its seq
test('re-run: an auction with one recorded fill and one that is not — the second keeps the first\'s seq and round (a recorded fill of ours + an external one; a recorded external one + ours outside the fair window, which HALTs as planned)', async () => {
  const setup = (chain) => {
    chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [AAA, REF_AAA] });
    chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [ASTER, REF_ASTER] });
    chain.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, ASTER, 100n * U, 1800n] });
    return lastId(chain);
  };
  // (a) ours recorded, theirs not.
  {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const id = setup(chain);
    fillBy(chain, OWNER, id, 30n * U);
    const c1 = ctxFor(chain, f);
    await reconcileSession(c1, await readVault(c1.reader, V), { halt: false });
    assert.deepEqual(loadPlan(f).fills.map((x) => [x.seq, x.round, x.external]), [[1, 1, false]]);
    fillBy(chain, EXT, id, 70n * U);
    const c2 = ctxFor(chain, f);
    await reconcileSession(c2, await readVault(c2.reader, V), { halt: true });
    const p = loadPlan(f);
    assert.deepEqual(p.fills.map((x) => [x.seq, x.round, x.bidder, x.external, x.auctionId]), [[1, 1, OWNER, false, id.toString()], [1, 1, EXT, true, id.toString()]], 'not adopted-<id>, not round null');
  }
  // (b) theirs recorded, ours not — ours at the top of the curve, outside the fair window.
  {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const id = setup(chain);
    fillBy(chain, EXT, id, 30n * U);
    const c1 = ctxFor(chain, f);
    await reconcileSession(c1, await readVault(c1.reader, V), { halt: true });
    fillBy(chain, OWNER, id, 70n * U);
    const c2 = ctxFor(chain, f);
    await assert.rejects(reconcileSession(c2, await readVault(c2.reader, V), { halt: true }), /HALT: adopted fill 0x[0-9a-f]+ landed at factor 10\d\d\d, outside \[10000, 10010\]/);
    const p = loadPlan(f);
    assert.deepEqual(p.fills.map((x) => [x.seq, x.round, x.bidder, x.external]), [[1, 1, EXT, true], [1, 1, OWNER, false]], 'recorded before the HALT, as planned #1 round 1');
  }
});

// ================================================ orphans: cancel first, then record
test('re-run with an orphan: the auction an earlier run left open is cancelled before any fill is recorded and read again after the cancel — a fill by another bidder that lands between our read and the cancel is recorded in this run, so round 1 does not trade it again; a HALT comes only after the orphan is cancelled', async () => {
  const setup = (chain) => {
    chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [AAA, REF_AAA] });
    chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [ASTER, REF_ASTER] });
    chain.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, ASTER, 100n * U, 1800n] });
    return lastId(chain);
  };
  // (a) another bidder fills 40 of 100 right before our cancel is sent.
  {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const id = setup(chain);
    const ctx = ctxFor(chain, f);
    let late = false;
    ctx.hook = async (point, info) => { if (point === 'before-orphan-cancel' && !late) { late = true; fillBy(chain, EXT, info.auctionId, 40n * U); } };
    const n0 = chain.sent.length;
    const seqs = await reconcileSession(ctx, await readVault(ctx.reader, V), { cancelOrphans: true, halt: true });
    assert.ok(late, 'the hook ran');
    assert.deepEqual(calls(chain, n0), ['fill@ext', 'cancelAuction'], 'their fill, then our cancel');
    assert.equal(chain.head.state.auctions[Number(id)].open, false, 'the orphan is closed');
    assert.deepEqual([...seqs], [1], 'planned #1 is adopted: round 1 does not trade it again');
    assert.deepEqual(loadPlan(f).fills.map((x) => [x.seq, x.round, x.bidder, x.external, x.sellTaken]), [[1, 1, EXT, true, (40n * U).toString()]]);
  }
  // (b) a fill of ours outside the fair window HALTs — after the orphan is cancelled.
  {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const id = setup(chain);
    fillBy(chain, OWNER, id, 30n * U);
    const ctx = ctxFor(chain, f);
    const n0 = chain.sent.length;
    await assert.rejects(reconcileSession(ctx, await readVault(ctx.reader, V), { cancelOrphans: true, halt: true }), /HALT: adopted fill 0x[0-9a-f]+ landed at factor 10\d\d\d, outside \[10000, 10010\]/);
    assert.deepEqual(calls(chain, n0), ['cancelAuction'], 'the orphan is cancelled before the HALT');
    assert.equal(chain.sent.at(-1).gas, GAS.openAuction, 'cancelAuction is sent with the limit of openAuction');
    assert.equal(chain.head.state.auctions[Number(id)].open, false);
    assert.deepEqual(loadPlan(f).fills.map((x) => [x.seq, x.round, x.bidder, x.external]), [[1, 1, OWNER, false]], 'recorded before the HALT');
  }
});

// ================================================ day-band vault: fair fill, loss at the anchors
// On a day-band vault fill() books lossAtRef at the loss anchors (yesterday's
// start prices), not at the current references. Here the sell leg (AAA)
// stood 2% higher at its anchor than now, the buy leg (ASTER) where it is: a
// fill at the fair point books lossAtRef > 0 although it loses nothing at
// the current references.
const anchored = (chain) => { chain.lossAnchors = { [lc(AAA)]: (REF_AAA * 102n) / 100n, [lc(ASTER)]: REF_ASTER }; };

test('day band: our fair fill whose lossAtRef (at the loss anchors) is > 0 but whose loss at the current references is 0 does not HALT; it is recorded with both references and the daily budget is logged — the same event on a vault without a day band still HALTs', async () => {
  // (a) day-band vault: the session goes on.
  {
    const chain = newChain();
    anchored(chain);
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const ctx = ctxFor(chain, f);
    ctx.dayBand = true;
    const rec = await runTrade(ctx, await readVault(ctx.reader, V), T1, 1);
    assert.ok(BigInt(rec.lossAtRef) > 0n, 'lossAtRef at the anchors is > 0');
    assert.ok(rec.factorBps >= 10_000 && rec.factorBps <= 10_010, `filled in the fair window (${rec.factorBps})`);
    assert.deepEqual([rec.refSell, rec.refBuy, rec.lossAtCurrentRef], [REF_AAA.toString(), REF_ASTER.toString(), '0']);
    const saved = loadPlan(f).fills[0];
    assert.deepEqual([saved.lossAtCurrentRef, saved.refSell, saved.refBuy], ['0', REF_AAA.toString(), REF_ASTER.toString()], 'saved in plan.fills');
    assert.ok(ctx.lines.some((l) => /daily loss budget \(at the loss anchors\): booked \d+/.test(l)), 'the budget is logged');
  }
  // (b) the same event on a vault without a day band: lossAtRef is the loss at the references there — HALT as before.
  {
    const chain = newChain();
    anchored(chain);
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const ctx = ctxFor(chain, f);
    ctx.dayBand = false;
    await assert.rejects(runTrade(ctx, await readVault(ctx.reader, V), T1, 1), /HALT: fill .* booked lossAtRef \d+ under the fair policy/);
    assert.equal(loadPlan(f).fills[0].lossAtCurrentRef, undefined, 'no day-band fields on such a vault');
  }
});

test('day band: a re-run adopts another bidder\'s fair fill with lossAtRef > 0 at the anchors without a HALT, and HALTs on our fill below fair (a loss at the current references); fillHalt stops on a loss at the current references, or an unknown one, of a fill of ours under --fill fair and of another bidder\'s fill at or above fair', async () => {
  const chain = newChain();
  anchored(chain);
  const pend = await priced(chain);
  const f = planOn(chain, pend, [T1]);
  chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [AAA, REF_AAA] });
  chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [ASTER, REF_ASTER] });
  chain.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, ASTER, 100n * U, 1800n] });
  chain.timeOffset = 1199n;
  fillBy(chain, EXT, lastId(chain), 40n * U); // 1,200 s of 1,800: factor 10,000
  chain.timeOffset = 5n; // one-shot: the next block 6 s after the last
  fillBy(chain, OWNER, lastId(chain), 60n * U); // ours at 1,206 s: 10200 − ⌊300·1206/1800⌋ = 9,999, below fair
  const ctx = ctxFor(chain, f);
  ctx.dayBand = true;
  // Our fill landed below fair (9,999): a loss at the current references — HALT.
  await assert.rejects(reconcileSession(ctx, await readVault(ctx.reader, V), { halt: true }), /HALT: adopted fill .* has a loss at the current references of \d+ under the fair policy/);
  const fills = loadPlan(f).fills;
  assert.equal(fills.length, 2, 'both recorded before the HALT');
  const ext = fills.find((x) => x.external);
  assert.equal(ext.factorBps, 10_000);
  assert.ok(BigInt(ext.lossAtRef) > 0n, 'the external fair fill booked a loss at the anchors');
  assert.equal(ext.lossAtCurrentRef, '0', 'and none at the current references: no HALT for it');
  // Pure rule.
  const v = { premiumBps: 200n, maxFillLossBps: 100n };
  const o = { fill: 'fair', fairWindowBps: 10 };
  const ours = { fillTx: '0xf', bidder: OWNER, auctionId: '0', external: false, factorBps: 10_005, elapsed: 1190, lossAtRef: '7' };
  assert.equal(fillHalt({ ...ours, lossAtCurrentRef: '0' }, { v, o, planned: true, duration: 1800n, dayBand: true }), null);
  assert.match(fillHalt({ ...ours, lossAtCurrentRef: '3' }, { v, o, planned: true, duration: 1800n, dayBand: true }), /HALT: adopted fill 0xf has a loss at the current references of 3 under the fair policy/);
  assert.match(fillHalt(ours, { v, o, planned: true, duration: 1800n, dayBand: true }), /HALT: adopted fill 0xf: its loss at the current references is unknown — check it by hand/);
  assert.match(fillHalt(ours, { v, o, planned: true, duration: 1800n }), /booked lossAtRef 7/, 'without a day band: unchanged');
  const theirs = { ...ours, bidder: EXT, external: true };
  assert.equal(fillHalt({ ...theirs, lossAtCurrentRef: '0' }, { v, o, planned: true, duration: 1800n, dayBand: true }), null);
  assert.match(fillHalt({ ...theirs, lossAtCurrentRef: '3' }, { v, o, planned: true, duration: 1800n, dayBand: true }), /at factor 10005 has a loss at the current references of 3 — at or above fair a fill loses nothing at the current references/);
  assert.equal(lossAtCurrentRef(100n, 499n, 10n, 2n), 2n);
  assert.equal(lossAtCurrentRef(100n, 500n, 10n, 2n), 0n);
});

test('day band: the references at the block of another bidder\'s fill at or above fair cannot be read — in a live run the fill is still recorded (lossAtCurrentRef null), the HALT says "unknown", and during our trade the open auction is cancelled before the stop; a re-run records it and HALTs the same way', async () => {
  /** ctx.pc with every refPrice read pinned at block `bad()` failing. */
  const failRefsAt = (ctx, bad) => {
    const orig = ctx.pc.readContract.bind(ctx.pc);
    ctx.pc.readContract = async (c) => {
      if (c.functionName === 'refPrice' && c.blockNumber != null && bad() != null && BigInt(c.blockNumber) === bad()) throw new Error('request timed out');
      return orig(c);
    };
  };
  // (a) during our trade: another bidder's fair fill whose references cannot be read.
  {
    const chain = newChain();
    anchored(chain);
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const ctx = ctxFor(chain, f);
    ctx.dayBand = true;
    let forged = null;
    let forgedBlock = null;
    ctx.hook = async (point, info) => {
      if (point === 'before-fill' && !forged) {
        forged = forgeFill(chain, { id: info.auctionId, bidder: EXT, take: 50n * U, pay: (50n * U * REF_AAA) / REF_ASTER });
        forgedBlock = chain.head.number;
      }
    };
    failRefsAt(ctx, () => forgedBlock);
    const n0 = chain.sent.length;
    await assert.rejects(runTrade(ctx, await readVault(ctx.reader, V), T1, 1), /HALT: external fill .* at factor 100\d\d: its loss at the current references is unknown/);
    assert.ok(!calls(chain, n0).includes('fill@ours'), 'our fill is not sent after the HALT');
    assert.equal(calls(chain, n0).at(-1), 'cancelAuction', 'the auction is cancelled before the run stops');
    assert.equal(chain.head.state.auctions[Number(lastId(chain))].open, false);
    const p = loadPlan(f);
    assert.deepEqual(p.fills.map((x) => [x.fillTx, x.external, x.lossAtCurrentRef]), [[forged, true, null]], 'recorded before the HALT, its loss at the current references unknown');
    assert.ok(p.sent.some((s) => /cancel auction \d+ before the HALT/.test(s.what)));
    assert.ok(ctx.lines.some((l) => new RegExp(`references at block ${forgedBlock} not read .* is unknown`).test(l)), 'the failed read is logged');
  }
  // (b) a re-run (reconcile) finds the same kind of fill: recorded, then HALT "unknown".
  {
    const chain = newChain();
    anchored(chain);
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [AAA, REF_AAA] });
    chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [ASTER, REF_ASTER] });
    chain.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, ASTER, 100n * U, 1800n] });
    chain.timeOffset = 1199n;
    fillBy(chain, EXT, lastId(chain), 100n * U); // factor 10,000
    const fillBlock = chain.head.number;
    const ctx = ctxFor(chain, f);
    ctx.dayBand = true;
    failRefsAt(ctx, () => fillBlock);
    await assert.rejects(reconcileSession(ctx, await readVault(ctx.reader, V), { halt: true }), /HALT: external fill .* at factor 10000: its loss at the current references is unknown/);
    const fills = loadPlan(f).fills;
    assert.deepEqual(fills.map((x) => [x.external, x.lossAtCurrentRef]), [[true, null]], 'recorded before the HALT');
  }
});

test('day band: a reference that reads 0 at the fill\'s block is not a price — the loss at the current references is unknown (null) and the HALT says so, as for an unreadable reference', async () => {
  // finalizeRemoval (anyone may call it) deletes the removed asset's
  // reference; a drain fill finalized in the same block then reads 0 there.
  // Stand-in: refPrice of the sell leg answers 0 at the fill's block.
  const chain = newChain();
  anchored(chain);
  const pend = await priced(chain);
  const f = planOn(chain, pend, [T1]);
  chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [AAA, REF_AAA] });
  chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [ASTER, REF_ASTER] });
  chain.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, ASTER, 100n * U, 1800n] });
  chain.timeOffset = 1199n;
  fillBy(chain, EXT, lastId(chain), 100n * U); // factor 10,000
  const fillBlock = chain.head.number;
  const ctx = ctxFor(chain, f);
  ctx.dayBand = true;
  const orig = ctx.pc.readContract.bind(ctx.pc);
  ctx.pc.readContract = async (c) => {
    if (c.functionName === 'refPrice' && c.blockNumber != null && BigInt(c.blockNumber) === fillBlock && lc(c.args[0]) === lc(AAA)) return 0n;
    return orig(c);
  };
  await assert.rejects(reconcileSession(ctx, await readVault(ctx.reader, V), { halt: true }), /HALT: external fill .* at factor 10000: its loss at the current references is unknown/);
  const fills = loadPlan(f).fills;
  assert.deepEqual(fills.map((x) => [x.external, x.lossAtCurrentRef, x.refSell, x.refBuy]), [[true, null, undefined, undefined]], 'recorded as unknown, not as 0');
  assert.ok(ctx.lines.some((l) => new RegExp(`references at block ${fillBlock} not read \\(.*reference of AAA reads 0`).test(l)), 'the zero reference is logged');
});

test('day band: OUR fill whose references cannot be read at its block — recorded with lossAtCurrentRef null, then HALT "unknown"', async () => {
  const chain = newChain();
  anchored(chain);
  const pend = await priced(chain);
  const f = planOn(chain, pend, [T1]);
  const ctx = ctxFor(chain, f);
  ctx.dayBand = true;
  const ourFillMined = () => chain.sent.some((s) => s.functionName === 'fill' && s.from === OWNER);
  const orig = ctx.pc.readContract.bind(ctx.pc);
  ctx.pc.readContract = async (c) => {
    if (c.functionName === 'refPrice' && c.blockNumber != null && ourFillMined() && BigInt(c.blockNumber) === chain.head.number) throw new Error('request timed out');
    return orig(c);
  };
  const n0 = chain.sent.length;
  await assert.rejects(runTrade(ctx, await readVault(ctx.reader, V), T1, 1), /HALT: fill 0x[0-9a-f]+ is recorded, but the references at block \d+ could not be read \(or one read 0\), so its loss at the current references is unknown/);
  assert.ok(calls(chain, n0).includes('fill@ours'), 'our fill was mined');
  const saved = loadPlan(f).fills;
  assert.equal(saved.length, 1, 'recorded before the HALT');
  assert.deepEqual([saved[0].external, saved[0].lossAtCurrentRef, saved[0].refSell, saved[0].refBuy], [false, null, undefined, undefined]);
  assert.ok(BigInt(saved[0].lossAtRef) > 0n, 'the event\'s lossAtRef (at the anchors) is kept as booked');
});

test('day band detection: an empty eth_getCode answer is asked again and never taken as "no day band"; still empty → REFUSED', async () => {
  const chain = newChain();
  const pend = await priced(chain);
  const f = planOn(chain, pend, [T1]);
  // (a) empty every time: refused, nothing cached.
  {
    const ctx = ctxFor(chain, f);
    ctx.pc.getCode = async () => '0x';
    const v = await readVault(ctx.reader, V);
    await assert.rejects(assetsWithoutLossAnchor(ctx, v), (e) => isRefused(e) && /has no code on this read .* refusing rather than guessing/.test(e.message));
    assert.equal(ctx.dayBand, undefined, 'no answer is cached');
  }
  // (b) empty twice, then the code: read again, then answered from the code.
  {
    const chain2 = newChain();
    const pend2 = await priced(chain2);
    const f2 = planOn(chain2, pend2, [T1], 'plan-b.json');
    const ctx = ctxFor(chain2, f2);
    const real = ctx.pc.getCode.bind(ctx.pc);
    let n = 0;
    ctx.pc.getCode = async (a) => (++n <= 2 ? '0x' : real(a));
    assert.deepEqual(await assetsWithoutLossAnchor(ctx, await readVault(ctx.reader, V)), []);
    assert.equal(n, 3);
    assert.equal(ctx.dayBand, false, 'the stand-in code has no day band');
  }
});

// ================================================ our auction is cancelled before a stop
/** The wallet of our signer with `before(req)` run ahead of each send. */
const beforeSend = (chain, ctx, before) => {
  const base = chain.wallet(OWNER);
  const w = { account: base.account, async writeContract(req) { await before(req); return base.writeContract(req); } };
  ctx.keeperWallet = w;
  ctx.bidderWallet = w;
};
/** Every simulation of cancelAuction is refused (the keeper role was moved, for one). */
const refuseCancel = (ctx) => {
  const orig = ctx.pc.simulateContract.bind(ctx.pc);
  ctx.pc.simulateContract = async (p) => {
    if (p.functionName === 'cancelAuction') throw Object.assign(new Error('NotKeeper'), { shortMessage: 'reverted: NotKeeper', cause: { name: 'ContractFunctionRevertedError', reason: 'NotKeeper', data: { errorName: 'NotKeeper' } } });
    return orig(p);
  };
};

test('a fill of ours refused with DailyBudgetExceeded: the auction is cancelled before the stop — refused in the simulation, and mined as a revert; another bidder\'s earlier fill is recorded; when the cancel fails the message says the auction is still open', async () => {
  const setup = async () => {
    const chain = newChain();
    anchored(chain);
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    const ctx = ctxFor(chain, f);
    ctx.dayBand = true;
    return { chain, f, ctx, n0: chain.sent.length };
  };
  // (a) refused in the simulation: the fill is not sent.
  {
    const { chain, f, ctx, n0 } = await setup();
    chain.lossCap = 0n;
    await assert.rejects(runTrade(ctx, await readVault(ctx.reader, V), T1, 1), (e) => isRefused(e) && e.revert === 'DailyBudgetExceeded' && /^fill #1 \(auction 0\): fill\(0, \d+\) would revert as .*DailyBudgetExceeded.*; auction 0 is cancelled$/s.test(e.message));
    assert.deepEqual(calls(chain, n0), ['setRefPrice', 'setRefPrice', 'openAuction', 'setRefPrice', 'setRefPrice', 'cancelAuction']);
    const u = chain.head.state.auctions[0];
    assert.deepEqual([u.open, u.remaining], [false, 100n * U]);
    assert.deepEqual(loadPlan(f).fills, []);
  }
  // (b) the budget is used up between the simulation and the block: a mined revert, nothing taken from this auction.
  {
    const { chain, f, ctx, n0 } = await setup();
    beforeSend(chain, ctx, (req) => { if (req.functionName === 'fill') chain.lossCap = 0n; });
    await assert.rejects(runTrade(ctx, await readVault(ctx.reader, V), T1, 1), /reverted on chain .*; auction 0 is cancelled$/s);
    assert.deepEqual(calls(chain, n0).slice(-2), ['fill@ours', 'cancelAuction']);
    assert.equal(chain.head.state.auctions[0].open, false);
    assert.deepEqual(loadPlan(f).fills, []);
  }
  // (c) another bidder fills 30 between our refused simulation and our cancel: recorded.
  {
    const { chain, f, ctx, n0 } = await setup();
    chain.lossCap = 0n;
    beforeSend(chain, ctx, (req) => { if (req.functionName === 'cancelAuction') { chain.lossCap = null; fillBy(chain, EXT, req.args[0], 30n * U); } });
    await assert.rejects(runTrade(ctx, await readVault(ctx.reader, V), T1, 1), /DailyBudgetExceeded.*; auction 0 is cancelled$/s);
    assert.deepEqual(calls(chain, n0).slice(-2), ['fill@ext', 'cancelAuction']);
    assert.deepEqual(loadPlan(f).fills.map((x) => [x.seq, x.bidder, x.external, x.sellTaken]), [[1, EXT, true, (30n * U).toString()]]);
  }
  // (d) the cancel is refused too: the first refusal is still the error, and it says the auction is open.
  {
    const { chain, ctx } = await setup();
    chain.lossCap = 0n;
    refuseCancel(ctx);
    await assert.rejects(runTrade(ctx, await readVault(ctx.reader, V), T1, 1), (e) => isRefused(e) && e.revert === 'DailyBudgetExceeded' && /auction 0 could not be cancelled before this stop \(.*NotKeeper.*\) — treat it as still open to other bidders: cancel it by hand$/s.test(e.message));
    assert.equal(chain.head.state.auctions[0].open, true);
  }
});

test('another bidder fills first more than three times in a row: the auction is cancelled and every fill of theirs recorded before the stop', async () => {
  const chain = newChain();
  const pend = await priced(chain);
  const f = planOn(chain, pend, [T1]);
  const ctx = ctxFor(chain, f);
  beforeSend(chain, ctx, (req) => { if (req.functionName === 'fill') fillBy(chain, EXT, req.args[0], 10n * U); });
  const n0 = chain.sent.length;
  await assert.rejects(runTrade(ctx, await readVault(ctx.reader, V), T1, 1), /4 times in a row .* — stopping; auction 0 is cancelled\. On a re-run round 1 counts #1 as done, and the residual rounds trade what the bound still needs/s);
  assert.equal(calls(chain, n0).at(-1), 'cancelAuction');
  const u = chain.head.state.auctions[0];
  assert.deepEqual([u.open, u.remaining], [false, 60n * U]);
  assert.deepEqual(loadPlan(f).fills.map((x) => [x.bidder, x.sellTaken]), Array(4).fill([EXT, (10n * U).toString()]));
});

test('HALT on our own partial fill: the unfilled rest of the auction is cancelled before the stop (unknown loss, lossAtRef on a vault without a day band, a loss at the current references), a drain is not finalized, and a failed cancel is said in the HALT', async () => {
  const run = async ({ T = T1, dayBand, prepare = () => {}, atFill = () => {}, ext = false }) => {
    const chain = newChain();
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1, T2]);
    const ctx = ctxFor(chain, f);
    ctx.dayBand = dayBand;
    prepare(chain, ctx);
    // A redemption in the window: the vault holds less than the auction sells.
    ctx.hook = async (point) => { if (point === 'before-fill') chain.mine((st) => { st.balances[lc(T.sellAddress)][lc(V)] = 60n * U; }); };
    beforeSend(chain, ctx, (req) => {
      if (req.functionName === 'fill') atFill(chain);
      if (ext && req.functionName === 'cancelAuction') { chain.mine((st) => { st.balances[lc(T.sellAddress)][lc(V)] = 100n * U; }); fillBy(chain, EXT, req.args[0], 5n * U); }
    });
    const n0 = chain.sent.length;
    let err = null;
    await runTrade(ctx, await readVault(ctx.reader, V), T, 1).catch((e) => { err = e; });
    return { chain, err, sent: calls(chain, n0), fills: loadPlan(f).fills, u: chain.head.state.auctions[0] };
  };
  const unreadable = (chain, ctx) => {
    const orig = ctx.pc.readContract.bind(ctx.pc);
    ctx.pc.readContract = async (c) => {
      const ours = chain.sent.find((s) => s.functionName === 'fill' && s.from === OWNER);
      if (c.functionName === 'refPrice' && ours && c.blockNumber === chain.receipts.get(lc(ours.hash)).blockNumber) throw new Error('request timed out');
      return orig(c);
    };
  };
  // (a) day band, the references at our fill's block cannot be read.
  {
    const r = await run({ dayBand: true, prepare: unreadable });
    assert.match(r.err.message, /^HALT: fill 0x[0-9a-f]+ is recorded, but the references at block \d+ could not be read .* before re-running; auction 0 is cancelled$/);
    assert.deepEqual(r.sent.slice(-2), ['fill@ours', 'cancelAuction']);
    assert.deepEqual([r.u.open, r.u.remaining], [false, 40n * U]);
    assert.deepEqual(r.fills.map((x) => [x.sellTaken, x.lossAtCurrentRef]), [[(60n * U).toString(), null]]);
  }
  // (b) no day band, a loss booked — on a drain, which is not finalized or drained again.
  {
    const r = await run({ T: T2, dayBand: false, prepare: (chain) => { chain.lossAnchors = { [lc(CRV)]: (REF_CRV * 102n) / 100n }; } });
    assert.match(r.err.message, /^HALT: fill 0x[0-9a-f]+ booked lossAtRef \d+ under the fair policy; auction 0 is cancelled$/);
    assert.deepEqual(r.sent.slice(-2), ['fill@ours', 'cancelAuction']);
    assert.equal(r.u.open, false);
  }
  // (c) day band, our fill mined 60 s late, below fair; another bidder's fill before our cancel is recorded.
  {
    const r = await run({ dayBand: true, ext: true, atFill: (chain) => { chain.timeOffset = 60n; } });
    assert.match(r.err.message, /^HALT: fill 0x[0-9a-f]+ has a loss at the current references of \d+ under the fair policy; auction 0 is cancelled$/);
    assert.deepEqual(r.sent.slice(-3), ['fill@ours', 'fill@ext', 'cancelAuction']);
    assert.deepEqual(r.fills.map((x) => [x.external, x.sellTaken]), [[false, (60n * U).toString()], [true, (5n * U).toString()]]);
  }
  // (d) the cancel is refused.
  {
    const r = await run({ dayBand: true, prepare: (chain, ctx) => { unreadable(chain, ctx); refuseCancel(ctx); } });
    assert.match(r.err.message, /^HALT: fill .* is unknown .*; auction 0 could not be cancelled before this stop .* — treat it as still open to other bidders: cancel it by hand$/);
    assert.equal(r.u.open, true);
  }
});

// ================================================ an unknown loss is read again on a re-run
test('day band re-run: a recorded fill without a loss at the current references is read again at its block — 0 is filled in and the run goes on; a loss stops where it is judged; another bidder\'s fill below fair is filled in and passes; still unreadable (or 0) stays null with one log line; a vault without a day band is untouched', async () => {
  /** One recorded fill of auction 0, `at` seconds in, whose loss is unknown. */
  const setup = async (bidder, at, { drop = false } = {}) => {
    const chain = newChain();
    anchored(chain);
    const pend = await priced(chain);
    const f = planOn(chain, pend, [T1]);
    chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [AAA, REF_AAA] });
    chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [ASTER, REF_ASTER] });
    chain.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, ASTER, 100n * U, 1800n] });
    chain.timeOffset = at - 1n;
    fillBy(chain, bidder, 0n, 100n * U);
    const block = chain.head.number;
    const first = ctxFor(chain, f);
    first.dayBand = true;
    await reconcileSession(first, await readVault(first.reader, V), { halt: false });
    const p = loadPlan(f);
    for (const k of ['refSell', 'refBuy', 'lossAtCurrentRef']) delete p.fills[0][k];
    if (!drop) p.fills[0].lossAtCurrentRef = null;
    savePlan(f, p);
    chain.mine((st) => { st.refPrice[lc(AAA)] = REF_AAA * 2n; }); // a later mark: the block of the fill must be read, not the head
    return { chain, f, block };
  };
  const again = async ({ chain, f }, { live = true, dayBand = true, halt = true, alter = () => {} } = {}) => {
    const ctx = ctxFor(chain, f, { live });
    ctx.dayBand = dayBand;
    alter(ctx);
    let err = null;
    await reconcileSession(ctx, await readVault(ctx.reader, V), { halt }).catch((e) => { err = e; });
    const r = loadPlan(f).fills;
    assert.equal(r.length, 1, 'never recorded twice');
    return { err, lines: ctx.lines, rec: r[0], three: [r[0].refSell, r[0].refBuy, r[0].lossAtCurrentRef] };
  };
  const refs = [REF_AAA.toString(), REF_ASTER.toString()];
  // (a) resolved to 0 — null, and the field absent.
  for (const drop of [false, true]) {
    const r = await again(await setup(OWNER, 1195n, { drop }));
    assert.equal(r.err, null);
    assert.deepEqual(r.three, [...refs, '0']);
    assert.ok(r.lines.some((l) => /filled in the loss at the current references of fill 0x[0-9a-f]+ \(#1, AAA→ASTER\): 0 /.test(l)));
  }
  // (b) resolved to a loss of our fill (9,950): filled in, then the stop; the next run does not stop on it again.
  {
    const s = await setup(OWNER, 1500n);
    const dry = await again(s, { live: false });
    assert.match(dry.err.message, /HALT: adopted fill .* has a loss at the current references of \d+/);
    assert.deepEqual(dry.three, [undefined, undefined, null], 'a dry run writes nothing');
    assert.ok(dry.lines.some((l) => /would fill in the loss/.test(l)));
    const r = await again(s);
    assert.match(r.err.message, /HALT: adopted fill .* has a loss at the current references of \d+ under the fair policy/);
    assert.deepEqual(r.three.slice(0, 2), refs);
    assert.ok(BigInt(r.three[2]) > 0n);
    assert.equal((await again(s)).err, null);
    // Without `halt` it is filled in and nothing stops.
    assert.equal((await again(await setup(OWNER, 1500n), { halt: false })).err, null);
  }
  // (c) another bidder's fill below fair: filled in, no stop.
  {
    const r = await again(await setup(EXT, 1500n));
    assert.equal(r.err, null);
    assert.ok(BigInt(r.three[2]) > 0n);
  }
  // (d) still unknown: unreadable, or a reference that reads 0 — no stop, one line that names the fill.
  for (const answer of [() => { throw new Error('request timed out'); }, () => 0n]) {
    const s = await setup(OWNER, 1500n);
    const r = await again(s, { alter: (ctx) => {
      const orig = ctx.pc.readContract.bind(ctx.pc);
      ctx.pc.readContract = async (c) => (c.functionName === 'refPrice' && c.blockNumber === s.block ? answer() : orig(c));
    } });
    assert.equal(r.err, null);
    assert.deepEqual(r.three, [undefined, undefined, null]);
    assert.equal(r.lines.filter((l) => l.includes(r.rec.fillTx) && /stays unknown/.test(l)).length, 1);
  }
  // A run refused for another reason leaves the record null: the next run still judges it.
  {
    const s = await setup(OWNER, 1500n);
    s.chain.head.state.refPrice[lc(AAA)] = REF_AAA;
    s.chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [AAA, REF_AAA] });
    s.chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [ASTER, REF_ASTER] });
    s.chain.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, ASTER, 10n * U, 1800n] });
    fillBy(s.chain, EXT, 1n, 10n * U);
    const p = loadPlan(s.f);
    savePlan(s.f, { ...p, trades: [T1, { ...T1, seq: 7 }, { ...T1, seq: 8 }] }); // the new fill matches two trades: REFUSED
    const r = await again(s);
    assert.ok(isRefused(r.err));
    assert.equal(r.three[2], null);
  }
  // (e) no day band: nothing is read or written.
  {
    const s = await setup(OWNER, 1500n, { drop: true });
    const before = fs.readFileSync(s.f, 'utf8');
    const r = await again(s, { dayBand: false });
    assert.equal(r.err, null);
    assert.equal(fs.readFileSync(s.f, 'utf8'), before);
    assert.ok(!r.lines.some((l) => /current references/.test(l)));
  }
});

test('day band re-run: a re-drain of ours filled at the open (round 1, seq "2.r1") whose loss is read again as 0 is not held to the fair window', async () => {
  const chain = newChain();
  const pend = await priced(chain);
  const f = planOn(chain, pend, [T1]);
  chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [AAA, REF_AAA] });
  chain.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, ASTER, U, 1800n] });
  fillBy(chain, OWNER, 0n, U);
  const c1 = ctxFor(chain, f);
  c1.dayBand = true;
  await reconcileSession(c1, await readVault(c1.reader, V), { halt: false });
  const p = loadPlan(f);
  Object.assign(p.fills[0], { seq: '2.r1', policy: 'open', lossAtCurrentRef: null });
  savePlan(f, p);
  const c2 = ctxFor(chain, f);
  c2.dayBand = true;
  await reconcileSession(c2, await readVault(c2.reader, V), { halt: true });
  assert.deepEqual([loadPlan(f).fills[0].lossAtCurrentRef, loadPlan(f).fills[0].factorBps], ['0', 10_200]);
});

// ================================================ the loss-anchor gate and the registry
test('day band: the loss-anchor gate skips a planned leg that has left the registry — a re-run of the plan after its removal was finalized cancels the auction left open and trades on; a registry asset without an anchor is refused, an asset in removal included; without a day band nothing is asked', async () => {
  /** Every address in `list` has the loss anchors of a daily mark today and yesterday. */
  const anchor = (chain, list) => {
    const today = chain.head.timestamp / 86_400n;
    const at = (d) => [REF_AAA, d, (d - 1n) * 86_400n];
    chain.head.state.anchors = Object.fromEntries(list.map((a) => [lc(a), { cur: at(today), prev: at(today - 1n) }]));
  };
  const askedOf = (ctx) => {
    const asked = [];
    const orig = ctx.pc.readContract.bind(ctx.pc);
    ctx.pc.readContract = async (c) => { if (/^refAnchor/.test(c.functionName)) asked.push(getAddress(c.args[0])); return orig(c); };
    return asked;
  };
  const isSkip = (l) => /no loss anchor is asked for/.test(l);
  const setup = async (list, { dayBand = true } = {}) => {
    const chain = newChain();
    const pend = await priced(chain);
    anchor(chain, list);
    const ctx = ctxFor(chain, planOn(chain, pend, [T2, T1]));
    ctx.dayBand = dayBand;
    return { chain, ctx, asked: askedOf(ctx) };
  };
  // (a) An earlier run sold all CRV, finalized it, opened #1 and stopped.
  {
    const { chain, ctx, asked } = await setup([AAA, BBB, CRV, ASTER]);
    for (const [a, p] of [[CRV, REF_CRV], [BBB, REF_BBB]]) chain.send(OWNER, { address: V, functionName: 'setRefPrice', args: [a, p] });
    chain.send(OWNER, { address: V, functionName: 'openAuction', args: [CRV, BBB, 4_000n * U, 1800n] });
    chain.timeOffset = 1_199n;
    fillBy(chain, OWNER, 0n, 4_000n * U);
    chain.send(OWNER, { address: V, functionName: 'finalizeRemoval', args: [CRV] });
    chain.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, ASTER, 100n * U, 1800n] });
    assert.deepEqual([chain.head.state.registry.includes(CRV), chain.head.state.anchors[lc(CRV)]], [false, undefined]);
    const n0 = chain.sent.length;
    await stageAuctions(ctx);
    assert.deepEqual([...new Set(asked)].sort(), [AAA, BBB, ASTER].sort(), 'no anchor is read for CRV');
    const skips = ctx.lines.filter(isSkip);
    assert.equal(skips.length, 1);
    assert.match(skips[0], new RegExp(`for CRV ${CRV}: in the registry when the plan was made, not in it at block \\d+`));
    assert.deepEqual([chain.sent[n0].functionName, chain.sent[n0].args[0]], ['cancelAuction', 1n], 'the auction left open is cancelled first');
    assert.deepEqual(chain.sent.slice(n0).filter((s) => s.functionName === 'openAuction').map((s) => s.args[0]), [AAA], 'CRV is not traded again');
    const p = loadPlan(ctx.planFile);
    assert.deepEqual(p.fills.map((x) => [x.seq, x.sell]), [[2, 'CRV'], [1, 'AAA']]);
    assert.deepEqual(p.finalize.map((x) => x.symbol), ['CRV']);
  }
  // (b) an asset in the registry, (c) an asset in removal that is still in it: refused as before, nothing sent.
  for (const [none, sym] of [[ASTER, 'ASTER'], [CRV, 'CRV']]) {
    const { chain, ctx } = await setup([AAA, BBB, CRV, ASTER].filter((a) => a !== none));
    if (none === CRV) assert.equal(chain.head.state.inRemoval[lc(CRV)], true);
    const n0 = chain.sent.length;
    await assert.rejects(stageAuctions(ctx), (e) => isRefused(e) && e.message.startsWith(`no loss anchor yet for ${sym} (UTC `));
    assert.equal(chain.sent.length, n0);
    assert.ok(!ctx.lines.some(isSkip));
  }
  // (d) no day band: no anchor is read, nothing is skipped or logged — a finalized leg included.
  {
    const { chain, ctx, asked } = await setup([], { dayBand: false });
    chain.mine((st) => { st.balances[lc(CRV)][lc(V)] = 0n; });
    chain.send(OWNER, { address: V, functionName: 'finalizeRemoval', args: [CRV] });
    assert.deepEqual(await assetsWithoutLossAnchor(ctx, await readVault(ctx.reader, V)), []);
    assert.deepEqual([asked, ctx.lines], [[], []]);
  }
});

// (e) the change was never announced: ASTER, a planned add, never entered the registry and nothing is pending.
for (const [order, trades] of [['the drain first', [T2, T1]], ['the buy of the add first', [T1, T2]]]) {
  test(`day band: a planned add that never entered the registry is still asked for its loss anchor — with nothing pending the auctions stage is refused and nothing is sent (${order})`, async () => {
    const chain = newChain();
    const today = chain.head.timestamp / 86_400n;
    const at = (d) => [REF_AAA, d, (d - 1n) * 86_400n];
    chain.head.state.anchors = Object.fromEntries([AAA, BBB, CRV].map((a) => [lc(a), { cur: at(today), prev: at(today - 1n) }]));
    const f = path.join(dir, 'plan.json');
    savePlan(f, { ...basePlan(chain), trades });
    const ctx = ctxFor(chain, f);
    ctx.dayBand = true;
    const v = await readVault(ctx.reader, V);
    assert.deepEqual([BigInt(v.pendingRegistryChange), v.assets.some((a) => a.address === ASTER)], [0n, false]);
    const n0 = chain.sent.length;
    await assert.rejects(stageAuctions(ctx), (e) => isRefused(e) && e.message.startsWith('no loss anchor yet for ASTER (UTC '));
    assert.equal(chain.sent.length, n0, 'nothing is sent');
    assert.equal(chain.head.state.balances[lc(CRV)][lc(V)], 4_000n * U);
    assert.ok(!ctx.lines.some((l) => /no loss anchor is asked for/.test(l)));
  });
}
