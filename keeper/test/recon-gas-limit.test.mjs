/**
 * keeper/basket-recon.mjs and the gas limit of what it sends: a call is
 * simulated with the limit it is sent with, so a limit that is too low
 * refuses before that call is sent; a transaction mined as a revert that used
 * its limit says so. Against keeper/test/fake-chain.mjs — no network, no key.
 *
 *   node --test keeper/test/recon-gas-limit.test.mjs
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicClient, custom, encodeErrorResult, getAddress, RpcRequestError, toHex } from 'viem';
import { savePlan, loadPlan, toRefPrice, readVault, VAULT_ABI } from '../basket-plan.mjs';
import { READ_TIMING } from '../readback.mjs';
import { GAS, ranOutOfGas, call, runTrade, settleSent } from '../basket-recon.mjs';
import { FakeChain } from './fake-chain.mjs';

READ_TIMING.stepMs = 2;
READ_TIMING.waitMs = 400;

const V = getAddress(`0x${'ee'.repeat(20)}`);
const OWNER = getAddress(`0x${'aa'.repeat(20)}`); // owner, keeper and bidder
const AAA = getAddress(`0x${'11'.repeat(20)}`);
const BBB = getAddress(`0x${'22'.repeat(20)}`);
const CCC = getAddress(`0x${'33'.repeat(20)}`);
const EXT = getAddress(`0x${'bb'.repeat(20)}`); // another bidder
const U = 10n ** 8n; // one token at 8 decimals
const REF_AAA = toRefPrice(10, 8);
const REF_BBB = toRefPrice(2, 8);
const REF_CCC = toRefPrice(0.5, 8);
const T1 = { seq: 1, sell: 'AAA', sellAddress: AAA, buy: 'BBB', buyAddress: BBB, sellAmount: (100n * U).toString(), duration: 1800, drain: false };
const FILL_GAS = GAS.fill(3); // three registry assets
const lc = (a) => a.toLowerCase();
const isRefused = (e) => e?.constructor?.name === 'Refused';

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recon-gas-')); });

/** A vault of three assets, a plan of one trade, and a live ctx that fills at the open. */
async function setup() {
  const chain = new FakeChain({
    vault: V, owner: OWNER,
    assets: [
      { address: AAA, symbol: 'mAAA', decimals: 8, balance: 1_000n * U, ref: REF_AAA, registry: true },
      { address: BBB, symbol: 'mBBB', decimals: 8, balance: 5_000n * U, ref: REF_BBB, registry: true },
      { address: CCC, symbol: 'mCCC', decimals: 8, balance: 4_000n * U, ref: REF_CCC, registry: true },
    ],
  });
  chain.head.state.bidders[lc(OWNER)] = true;
  for (const t of [AAA, BBB, CCC]) chain.head.state.balances[lc(t)][lc(OWNER)] = 10n ** 15n;
  const planFile = path.join(dir, `plan-${Math.random().toString(36).slice(2)}.json`);
  savePlan(planFile, {
    index: 'qdefi', date: new Date().toISOString().slice(0, 10), chainId: 91342, vault: V,
    block: { number: chain.head.number.toString(), timestamp: chain.head.timestamp.toString() },
    registry: [['AAA', AAA, REF_AAA], ['BBB', BBB, REF_BBB], ['CCC', CCC, REF_CCC]].map(([symbol, address, p]) => ({ symbol, address, planRefPrice: p.toString() })),
    adds: [], removes: [], announce: null, notes: [], trades: [T1], fills: [], finalize: [], firstPrices: [], targets: [], sent: [],
    policy: { duration: 1800, minTradeUsd: 1, tolerancePoints: 5 },
  });
  const reader = chain.reader();
  const wallet = chain.wallet(OWNER);
  const lines = [];
  const ctx = {
    o: { index: 'qdefi', stage: 'test', allowPlanDate: true, fill: 'open', fairWindowBps: 10, firstPriceTol: 0.02, refDriftTol: 0.05, warp: true, faucet: true, maxFaucetCalls: 60, maxRounds: 3 },
    log: (m) => lines.push(m), lines,
    plan: loadPlan(planFile), planFile, reader, pc: reader.publicClient, devNode: true,
    keeperAddr: OWNER, keeperWallet: wallet, bidderAddr: OWNER, bidderWallet: wallet, live: true, hook: null,
    pendingThisRun: new Set(), floor: 0n, receipts: new Map(), events: null,
  };
  return { chain, ctx, planFile };
}
const rejection = (p) => p.then(() => assert.fail('it did not reject'), (e) => e);
/** An open auction of 100 AAA for BBB; returns its id. */
function openAuction(chain) {
  chain.send(OWNER, { address: V, functionName: 'openAuction', args: [AAA, BBB, 100n * U, 1800n] });
  return BigInt(chain.head.state.auctions.length - 1);
}
const repost = (ctx, gas = 120_000n) => call(ctx, { who: 'keeper', to: V, functionName: 'setRefPrice', args: [AAA, REF_AAA], gas, what: 're-post AAA' });
const fill = (ctx, id, take, gas) => call(ctx, { who: 'bidder', to: V, functionName: 'fill', args: [id, take], gas, what: `fill #1 (auction ${id})` });
const trade = async (ctx) => runTrade(ctx, await readVault(ctx.reader, V), T1, 1);
/** The error viem's simulateContract throws for a node's JSON-RPC error { code, message, data }. */
function nodeError(error) {
  const pc = createPublicClient({ transport: custom({ async request({ method }) { throw new RpcRequestError({ body: { method }, error, url: 'http://node.test' }); } }, { retryCount: 0 }) });
  return rejection(pc.simulateContract({ address: V, abi: VAULT_ABI, functionName: 'fill', args: [0n, 1n], account: OWNER }));
}
const OVER_RATE_LIMIT = { code: -32016, message: 'over rate limit' };
/** The fill's simulations `when(p)` picks are answered with `error`. */
function answerFill(ctx, when, error) {
  const orig = ctx.pc.simulateContract;
  ctx.pc.simulateContract = async (p) => { if (p.functionName === 'fill' && when(p)) throw await nodeError(error); return orig(p); };
}
const withLimit = (p) => p.gas != null;
const withoutLimit = (p) => p.gas == null;
const needForFill = (need, phases = ['simulate', 'estimate', 'send']) => (c, phase) => (c.functionName === 'fill' && phases.includes(phase) ? need : null);

/** The lowest gas limit each call passed with on a fork of GIWA Sepolia on
 *  2026-12-22, day-band vault. */
const MEASURED_2026_12_22 = {
  fill20: 555_214n, // 20 assets, the worst state measured
  fill21: 591_705n, // 21 assets: 591,693 measured, + 12 for an auction id with a nonzero byte
  fillPerAsset: 17_738n, // one more held asset whose reference is fresh and posted that day
  post: 106_557n,
  openAuction: 150_235n,
  cancelAuction: 32_605n, // sent with GAS.openAuction
  execute: 122_493n, // one add, one remove
  announcePriced: 112_411n, // one priced add, one remove
  finalize: 105_025n, // 21 assets; the keeper passes assetCount + 2
  approve: 46_679n,
  faucet: 50_675n,
};

test('GAS: every line whose call was measured on 2026-12-22 is at least 1.4 times the largest number measured for it, and the fill\'s for every asset count from 20 to the vault\'s maximum of 32; every line of the table has the values written here', () => {
  const M = MEASURED_2026_12_22;
  const holds = (limit, need, what) => assert.ok(limit * 10n >= need * 14n, `${what}: ${limit} is under 1.4 × ${need}`);
  holds(GAS.fill(20), M.fill20, 'fill, 20 assets');
  holds(GAS.fill(21), M.fill21, 'fill, 21 assets');
  holds(GAS.post, M.post, 'setRefPrice');
  holds(GAS.openAuction, M.openAuction, 'openAuction');
  holds(GAS.openAuction, M.cancelAuction, 'cancelAuction');
  holds(GAS.execute(2), M.execute, 'executeRegistryChange');
  holds(GAS.announcePriced(1, 1), M.announcePriced, 'announceRegistryChange');
  holds(GAS.finalize(23), M.finalize, 'finalizeRemoval');
  holds(GAS.approve, M.approve, 'approve');
  holds(GAS.faucet, M.faucet, 'faucet');
  // The worst case projected from 21 assets by the cost of one more. At 20
  // this is above the number measured: no 20-asset case with the buy asset
  // not yet held was run.
  for (let n = 20; n <= 32; n++) holds(GAS.fill(n), M.fill21 + M.fillPerAsset * BigInt(n - 21), `fill, ${n} assets (projected)`);
  assert.deepEqual([GAS.post, GAS.openAuction, GAS.approve, GAS.faucet], [160_000n, 220_000n, 80_000n, 100_000n]);
  assert.deepEqual([GAS.announce(1), GAS.announce(2)], [195_000n, 240_000n]);
  assert.deepEqual([GAS.announcePriced(1, 1), GAS.announcePriced(2, 1), GAS.announcePriced(1, 2)], [275_000n, 355_000n, 320_000n]);
  assert.deepEqual([GAS.execute(1), GAS.execute(2)], [180_000n, 240_000n]);
  assert.deepEqual([GAS.fill(20), GAS.fill(21)], [870_000n, 897_000n]);
  assert.deepEqual([GAS.finalize(22), GAS.finalize(23)], [296_000n, 304_000n]);
});

test('ranOutOfGas: true from 63/64 of the limit up, false below it or when either number is missing; decimal strings are read', () => {
  assert.equal(ranOutOfGas(512_000n, 512_000n), true);
  assert.equal(ranOutOfGas(504_000n, 512_000n), true, 'exactly 63/64');
  assert.equal(ranOutOfGas(503_999n, 512_000n), false);
  assert.equal(ranOutOfGas(512_000n, null), false);
  assert.equal(ranOutOfGas(512_000n, undefined), false);
  assert.equal(ranOutOfGas(null, 512_000n), false);
  assert.equal(ranOutOfGas('504000', '512000'), true);
  assert.equal(ranOutOfGas('503999', '512000'), false);
  assert.equal(ranOutOfGas(504_000, '512000'), true);
});

test('call(): the simulation carries the gas limit the transaction is sent with, and the "sent" entry records it', async () => {
  const { chain, ctx, planFile } = await setup();
  await repost(ctx, 123_456n);
  assert.deepEqual(chain.simulated.map((s) => s.gas), [123_456n], 'one simulation');
  assert.equal(chain.sent.at(-1).gas, 123_456n);
  assert.equal(loadPlan(planFile).sent.at(-1).gasLimit, '123456');
});

test('call(): a gas limit that is too low refuses before the call is sent, with the node\'s estimate — before and after the run\'s first receipt', async () => {
  for (const afterReceipt of [false, true]) {
    const { chain, ctx, planFile } = await setup();
    const id = openAuction(chain);
    if (afterReceipt) await repost(ctx);
    const estimates = [];
    const orig = ctx.pc.estimateContractGas;
    ctx.pc.estimateContractGas = (p) => { estimates.push(p); return orig(p); };
    chain.gasNeed = needForFill(600_000n);
    const [nSent, nSim, planSent] = [chain.sent.length, chain.simulated.length, loadPlan(planFile).sent];
    const e = await rejection(fill(ctx, id, 100n * U, 512_000n));
    assert.ok(isRefused(e), String(e));
    for (const s of ['is not sent', 'gas limit 512000', 'Transaction creation failed.: out of gas: gas required exceeds: 512000', 'without a limit it passes', 'estimates 600000', 'The limit is too low']) assert.ok(e.message.includes(s), `"${s}" in: ${e.message}`);
    assert.deepEqual([e.gasLimit, e.gasEstimate, e.revert, e.atBlock], [512_000n, 600_000n, null, afterReceipt ? chain.head.number : null]);
    assert.equal(chain.sent.length, nSent, 'nothing sent');
    assert.deepEqual(loadPlan(planFile).sent, planSent);
    const sims = chain.simulated.slice(nSim);
    assert.deepEqual(sims.map((s) => [s.functionName, s.gas]), [['fill', 512_000n], ['fill', null]]);
    assert.equal(estimates.at(-1).gas, undefined, 'the estimate has no limit');
    assert.equal(estimates.at(-1).blockNumber ?? null, sims[1].blockNumber, 'and is made at the block of the second simulation');
    assert.equal(sims[1].blockNumber != null, afterReceipt);
  }
});

test('call(): the estimate that guards a function without a return value carries no gas limit — a node that would refuse the capped estimate does not stop the call', async () => {
  const { chain, ctx } = await setup();
  await repost(ctx); // from here on simulate() also estimates such a call
  chain.gasNeed = (c, phase) => (phase === 'estimate' ? GAS.post + 1n : null);
  const [nSim, nEst] = [chain.simulated.length, chain.estimated.length];
  await repost(ctx, GAS.post);
  assert.deepEqual([chain.sent.at(-1).functionName, chain.sent.at(-1).gas], ['setRefPrice', GAS.post]);
  assert.deepEqual(chain.simulated.slice(nSim).map((s) => s.gas), [GAS.post], 'the simulation carries it');
  assert.deepEqual(chain.estimated.slice(nEst).map((s) => [s.functionName, s.gas]), [['setRefPrice', null]]);
  assert.ok(chain.simulated.at(-1).blockNumber != null);
  assert.equal(chain.estimated.at(-1).blockNumber, chain.simulated.at(-1).blockNumber, 'and it is made at the simulation\'s block');
});

test('the library sends a simulation\'s gas limit to the node with eth_call, and leaves one out of eth_estimateGas', async () => {
  const asked = [];
  const pc = createPublicClient({ transport: custom({ async request({ method, params }) { asked.push([method, params?.[0]?.gas ?? null]); return method === 'eth_estimateGas' ? '0xa1a6' : '0x'; } }) });
  const post = { address: V, abi: VAULT_ABI, functionName: 'setRefPrice', args: [AAA, REF_AAA], account: OWNER, gas: GAS.post };
  await pc.simulateContract(post);
  await pc.simulateContract({ ...post, blockNumber: 7n });
  await pc.estimateContractGas(post);
  assert.deepEqual(asked, [['eth_call', toHex(GAS.post)], ['eth_call', toHex(GAS.post)], ['eth_estimateGas', null]]);
});

test('call(): the limit fails and the estimate cannot be read — still refused, without a number', async () => {
  const { chain, ctx } = await setup();
  const id = openAuction(chain);
  chain.gasNeed = needForFill(600_000n);
  ctx.pc.estimateContractGas = async () => { throw new Error('fake: no estimate'); };
  const n = chain.sent.length;
  const e = await rejection(fill(ctx, id, 100n * U, 512_000n));
  assert.ok(isRefused(e), String(e));
  assert.match(e.message, /without a limit it passes\. The node gave no estimate: run again\. If it stops here again/);
  assert.equal(e.gasEstimate, null);
  assert.equal(chain.sent.length, n);
});

test('call(): a refusal by the contract keeps its name, whether or not the gas limit is also too low', async () => {
  for (const tooLow of [false, true]) {
    const { chain, ctx } = await setup();
    const id = openAuction(chain);
    // The node runs out of gas before it reaches the contract's rule.
    if (tooLow) answerFill(ctx, withLimit, { code: -32003, message: 'out of gas: gas required exceeds: 512000' });
    const n = chain.sent.length;
    const e = await rejection(fill(ctx, id, 101n * U, 512_000n));
    assert.ok(isRefused(e), String(e));
    assert.equal(e.revert, 'CapExceeded');
    assert.match(e.message, /would revert as/);
    assert.doesNotMatch(e.message, /gas limit/);
    assert.deepEqual(chain.simulated.map((s) => s.gas), tooLow ? [null] : [512_000n, null]);
    assert.equal(chain.sent.length, n);
  }
});

test('call(): the capped simulation is cut short by gas and the contract refuses the call without the limit — the contract\'s refusal is reported', async () => {
  const { chain, ctx } = await setup();
  const id = openAuction(chain);
  const orig = ctx.pc.simulateContract;
  ctx.pc.simulateContract = async (p) => { if (p.gas != null) throw new Error('out of gas'); return orig(p); };
  const e = await rejection(fill(ctx, id, 101n * U, 512_000n));
  assert.ok(isRefused(e) && e.revert === 'CapExceeded' && /would revert as/.test(e.message), String(e));
});

test('call(): the simulation without the limit runs at a block no older than the first one\'s — a node one block behind cannot turn a lost race into a gas problem', async () => {
  const { chain, ctx } = await setup();
  const id = openAuction(chain);
  await repost(ctx);
  chain.send(OWNER, { address: V, functionName: 'fill', args: [id, 40n * U] }); // another fill the run has no receipt of
  const raced = chain.head.number;
  assert.ok(raced > ctx.floor);
  const orig = ctx.pc.simulateContract;
  ctx.pc.simulateContract = async (p) => { try { return await orig(p); } catch (e) { if (p.gas != null) { chain.lagModes = ['stale']; chain.lagNow(2); } throw e; } };
  const n = chain.simulated.length;
  const e = await rejection(fill(ctx, id, 100n * U, 512_000n));
  assert.ok(isRefused(e) && e.revert === 'CapExceeded', String(e));
  assert.equal(e.atBlock, raced);
  assert.ok(chain.simulated.slice(n).every((s) => s.blockNumber >= raced));
});

/** No node answers a fill's simulation without a limit (every read lacks the block). */
function noUncappedFill(ctx) {
  const orig = ctx.pc.simulateContract;
  ctx.pc.simulateContract = async (p) => { if (p.functionName === 'fill' && p.gas == null) throw new Error('header not found'); return orig(p); };
}

test('call(): the first simulation fails and no node answers the second within the read bound — the first answer stands as a refusal', async () => {
  const { chain, ctx } = await setup();
  const id = openAuction(chain);
  await repost(ctx);
  noUncappedFill(ctx);
  const n = chain.sent.length;
  chain.gasNeed = needForFill(600_000n);
  const gas = await rejection(fill(ctx, id, 100n * U, 512_000n));
  const cap = await rejection(fill(ctx, id, 101n * U, 512_000n));
  for (const e of [gas, cap]) {
    assert.ok(isRefused(e), String(e));
    assert.match(e.message, /would fail as .* with its gas limit 512000 — .*could not be read \(.*no answer after/);
    assert.equal(e.gasLimit, 512_000n);
    assert.equal(e.atBlock, chain.head.number);
  }
  assert.ok(gas.message.includes('out of gas: gas required exceeds: 512000'), gas.message);
  assert.deepEqual([gas.revert, cap.revert], [null, 'CapExceeded'], 'the first error\'s name');
  assert.equal(chain.sent.length, n, 'nothing sent');
});

test('runTrade: a fill refused on the first simulation\'s answer alone — the auction is cancelled before the stop', async () => {
  const { chain, ctx } = await setup();
  chain.gasNeed = needForFill(FILL_GAS + 1n);
  noUncappedFill(ctx);
  const e = await rejection(trade(ctx));
  assert.ok(isRefused(e), String(e));
  assert.match(e.message, /would fail as .*could not be read .*; auction 0 is cancelled$/);
  assert.deepEqual(chain.sent.map((s) => s.functionName), ['openAuction', 'setRefPrice', 'setRefPrice', 'cancelAuction']);
  assert.equal(chain.head.state.auctions[0].open, false);
});

test('runTrade: a fill refused CapExceeded because another bidder filled first, and the node refuses the second simulation (over rate limit) — the race is still seen and the rest filled', async () => {
  const { chain, ctx, planFile } = await setup();
  chain.head.state.bidders[lc(EXT)] = true;
  chain.head.state.balances[lc(BBB)][lc(EXT)] = 10n ** 15n;
  // The other bidder fills 40 right after our last read before the fill (the factor).
  const read = ctx.pc.readContract;
  let raced = false;
  ctx.pc.readContract = async (c) => {
    const out = await read(c);
    if (c.functionName === 'curveFactorBps' && !raced) { raced = true; chain.send(EXT, { address: V, functionName: 'fill', args: [c.args[0], 40n * U] }); }
    return out;
  };
  answerFill(ctx, withoutLimit, OVER_RATE_LIMIT);
  await trade(ctx);
  assert.deepEqual(chain.sent.map((s) => [s.functionName, s.from]), [['openAuction', OWNER], ['setRefPrice', OWNER], ['setRefPrice', OWNER], ['fill', EXT], ['fill', OWNER]], 'no cancel');
  assert.deepEqual(chain.sent.at(-1).args, [0n, 60n * U]);
  assert.ok(ctx.lines.some((l) => /another bidder filled auction 0 before our fill landed \(.*CapExceeded/.test(l)));
  assert.deepEqual(loadPlan(planFile).fills.map((x) => [x.bidder, x.sellTaken]), [[EXT, (40n * U).toString()], [OWNER, (60n * U).toString()]]);
});

test('a fill that runs out of gas under its limit, and a node that refuses the second simulation (over rate limit, or an internal error viem names a revert) — the first answer stands, and runTrade cancels the auction', async () => {
  for (const [error, text] of [[OVER_RATE_LIMIT, 'over rate limit'], [{ code: -32603, message: 'internal error' }, 'internal error']]) {
    {
      const { chain, ctx } = await setup();
      const id = openAuction(chain);
      chain.gasNeed = needForFill(600_000n);
      answerFill(ctx, withoutLimit, error);
      const n = chain.sent.length;
      const e = await rejection(fill(ctx, id, 100n * U, 512_000n));
      assert.ok(isRefused(e), String(e));
      assert.match(e.message, new RegExp(`would fail as .* with its gas limit 512000 — .*out of gas.*; whether the contract refuses it or the limit is too low could not be read \\(.*${text}.*\\)$`));
      assert.deepEqual([e.gasLimit, e.revert], [512_000n, null]);
      assert.equal(chain.sent.length, n, 'nothing sent');
    }
    const { chain, ctx } = await setup();
    chain.gasNeed = needForFill(FILL_GAS + 1n);
    answerFill(ctx, withoutLimit, error);
    const e = await rejection(trade(ctx));
    assert.ok(isRefused(e), String(e));
    assert.match(e.message, /would fail as .*; auction 0 is cancelled$/);
    assert.equal(chain.sent.at(-1).functionName, 'cancelAuction');
  }
});

test('call(): the node refuses the first simulation (over rate limit) and the second passes with an estimate below the limit, or equal to it — refused, and the limit is not called too low', async () => {
  for (const estimate of [100_000n, 512_000n]) {
    const { chain, ctx } = await setup();
    const id = openAuction(chain);
    chain.gasNeed = needForFill(estimate);
    answerFill(ctx, withLimit, OVER_RATE_LIMIT);
    const n = chain.sent.length;
    const e = await rejection(fill(ctx, id, 100n * U, 512_000n));
    assert.ok(isRefused(e), String(e));
    assert.match(e.message, new RegExp(`it fails \\(.*over rate limit\\), and without a limit it passes; the node estimates ${estimate} gas for it\\. The estimate is not above the limit`));
    assert.match(e.message, /reads as out of gas or as a revert without a name, raise this call's line in GAS/);
    assert.doesNotMatch(e.message, /The limit is too low|above the estimate/);
    assert.equal(chain.sent.length, n);
  }
});

test('call(): out of gas inside a call the vault makes, answered as an empty revert (code 3, data "0x") — the limit is still found too low, before and after the run\'s first receipt', async () => {
  for (const afterReceipt of [false, true]) {
    const { chain, ctx } = await setup();
    const id = openAuction(chain);
    if (afterReceipt) await repost(ctx);
    assert.equal(ctx.floor > 0n, afterReceipt);
    chain.gasNeed = needForFill(600_000n);
    answerFill(ctx, withLimit, { code: 3, message: 'execution reverted', data: '0x' });
    const n = chain.sent.length;
    const e = await rejection(fill(ctx, id, 100n * U, 512_000n));
    assert.ok(isRefused(e), String(e));
    assert.match(e.message, /is not sent — .*execution reverted.*; the node estimates 600000 gas for it\. The limit is too low/);
    assert.deepEqual([e.revert, e.gasEstimate], [null, 600_000n]);
    assert.equal(chain.sent.length, n);
  }
});

test('call(): a refusal by the contract that a node sends as an internal error with the revert data (code -32603) is read as the contract\'s', async () => {
  const { chain, ctx } = await setup();
  const id = openAuction(chain);
  chain.gasNeed = needForFill(600_000n);
  answerFill(ctx, withoutLimit, { code: -32603, message: 'execution reverted', data: encodeErrorResult({ abi: VAULT_ABI, errorName: 'CapExceeded' }) });
  const e = await rejection(fill(ctx, id, 100n * U, 512_000n));
  assert.ok(isRefused(e), String(e));
  assert.match(e.message, /would revert as .* — CapExceeded/);
  assert.equal(e.revert, 'CapExceeded');
});

test('call(): a revert without a name (code 3, data "0x" or no data) in the simulation without the limit is read as the contract\'s refusal', async () => {
  for (const data of ['0x', undefined]) {
    const { chain, ctx } = await setup();
    const id = openAuction(chain);
    chain.gasNeed = needForFill(600_000n);
    answerFill(ctx, withoutLimit, { code: 3, message: 'execution reverted', ...(data ? { data } : {}) });
    const n = chain.sent.length;
    const e = await rejection(fill(ctx, id, 100n * U, 512_000n));
    assert.ok(isRefused(e), String(e));
    assert.match(e.message, /would revert as .* — .*execution reverted/);
    assert.doesNotMatch(e.message, /could not be read|gas limit/);
    assert.equal(chain.sent.length, n);
  }
});

test('call(): an internal error of the node (code -32603, no data) is shown in the node\'s own words, not as a revert of the contract', async () => {
  const { chain, ctx } = await setup();
  const id = openAuction(chain);
  chain.gasNeed = needForFill(600_000n);
  answerFill(ctx, withoutLimit, { code: -32603, message: 'internal error' });
  const e = await rejection(fill(ctx, id, 100n * U, 512_000n));
  assert.ok(isRefused(e), String(e));
  assert.match(e.message, /could not be read \(internal error\)$/);
  assert.doesNotMatch(e.message, /reverted with the following reason/);
});

test('call(): a refusal by the contract, and a node that refuses the second simulation (over rate limit) — the contract\'s name stays in the text', async () => {
  const { chain, ctx } = await setup();
  const id = openAuction(chain);
  answerFill(ctx, withLimit, { code: 3, message: 'execution reverted', data: encodeErrorResult({ abi: VAULT_ABI, errorName: 'CapExceeded' }) });
  answerFill(ctx, withoutLimit, OVER_RATE_LIMIT);
  const n = chain.sent.length;
  const e = await rejection(fill(ctx, id, 100n * U, 512_000n));
  assert.ok(isRefused(e), String(e));
  assert.match(e.message, /would fail as .* with its gas limit 512000 — CapExceeded.*could not be read \(.*over rate limit\)$/);
  assert.equal(e.revert, 'CapExceeded');
  assert.equal(chain.sent.length, n, 'nothing sent');
});

test('ensureInventory (through runTrade): the bidder\'s faucet and approve calls are sent with their own lines of the GAS table', async () => {
  const { chain, ctx } = await setup();
  const st = chain.head.state;
  st.balances[lc(BBB)][lc(OWNER)] = 0n;
  st.faucet[lc(BBB)] = 300n * U; // 510 BBB needed at the open: two calls
  const read = ctx.pc.multicall;
  ctx.pc.multicall = async (p) => (await read(p)).map((x, i) => (p.contracts[i].functionName === 'allowance' ? 0n : x));
  await trade(ctx);
  assert.deepEqual(chain.sent.slice(0, 4).map((s) => [s.functionName, s.gas]), [['faucet', GAS.faucet], ['faucet', GAS.faucet], ['approve', GAS.approve], ['openAuction', GAS.openAuction]]);
});

test('runTrade: no node has the block for any simulation of the fill — "could not be simulated", not a refusal: only the capped simulation is tried and the auction is not cancelled', async () => {
  const { chain, ctx } = await setup();
  const orig = ctx.pc.simulateContract;
  ctx.pc.simulateContract = async (p) => { const out = await orig(p); if (p.functionName === 'fill') throw new Error('header not found'); return out; };
  const e = await rejection(trade(ctx));
  assert.ok(!isRefused(e), String(e));
  assert.match(e.message, /could not be simulated — .*no answer after/);
  const sims = chain.simulated.filter((s) => s.functionName === 'fill');
  assert.ok(sims.length > 1 && sims.every((s) => s.gas === FILL_GAS), 'repeated within the bound, always with the limit');
  assert.deepEqual(chain.sent.map((s) => s.functionName), ['openAuction', 'setRefPrice', 'setRefPrice']);
});

test('call(): a dry run refuses a gas limit that is too low the same way, and sends nothing', async () => {
  const { chain, ctx } = await setup();
  const id = openAuction(chain);
  ctx.live = false;
  chain.gasNeed = needForFill(600_000n);
  const n = chain.sent.length;
  const e = await rejection(fill(ctx, id, 100n * U, 512_000n));
  assert.ok(isRefused(e) && /is not sent — .*The limit is too low/.test(e.message), String(e));
  assert.equal(chain.sent.length, n);
});

test('runTrade: each transaction of a trade is sent with its own line of the GAS table', async () => {
  const { chain, ctx } = await setup();
  await trade(ctx);
  assert.deepEqual(chain.sent.map((s) => [s.functionName, s.gas]), [['openAuction', GAS.openAuction], ['setRefPrice', GAS.post], ['setRefPrice', GAS.post], ['fill', FILL_GAS]]);
});

test('runTrade: a fill whose gas limit is too low is not sent, and the auction is cancelled before the stop', async () => {
  const { chain, ctx, planFile } = await setup();
  chain.gasNeed = needForFill(FILL_GAS + 1n);
  const e = await rejection(trade(ctx));
  assert.ok(isRefused(e), String(e));
  assert.match(e.message, /is not sent/);
  assert.match(e.message, /; auction 0 is cancelled$/);
  assert.deepEqual(chain.sent.map((s) => [s.functionName, s.gas]), [['openAuction', GAS.openAuction], ['setRefPrice', GAS.post], ['setRefPrice', GAS.post], ['cancelAuction', GAS.openAuction]]);
  assert.deepEqual(loadPlan(planFile).fills, []);
  const u = chain.head.state.auctions[0];
  assert.deepEqual([u.open, u.remaining], [false, 100n * U]);
});

test('runTrade: a re-post whose gas limit is too low is not sent, and the stage stops with the auction open', async () => {
  const { chain, ctx, planFile } = await setup();
  chain.gasNeed = (c) => (c.functionName === 'setRefPrice' ? GAS.post + 1n : null);
  const e = await rejection(trade(ctx));
  assert.ok(isRefused(e), String(e));
  for (const s of ['is not sent', `gas limit ${GAS.post}`, 'without a limit it passes', `estimates ${GAS.post + 1n}`, 'The limit is too low']) assert.ok(e.message.includes(s), `"${s}" in: ${e.message}`);
  assert.deepEqual(chain.sent.map((s) => [s.functionName, s.gas]), [['openAuction', GAS.openAuction]]);
  assert.deepEqual(loadPlan(planFile).fills, []);
  const u = chain.head.state.auctions[0];
  assert.deepEqual([u.open, u.remaining], [true, 100n * U]);
});

test('runTrade: a fill that passes its simulation and runs out of gas when mined — all of the limit, or all but 1/64 — says so, and the auction is cancelled', async () => {
  for (const left of [0n, FILL_GAS / 64n]) {
    const { chain, ctx, planFile } = await setup();
    chain.gasLeftOnOog = left;
    chain.gasNeed = (c, phase) => (c.functionName !== 'fill' ? null : phase === 'send' ? FILL_GAS + 1n : FILL_GAS);
    const e = await rejection(trade(ctx));
    for (const s of ['reverted on chain', 'out of gas', `gas limit of ${FILL_GAS}`, 'auction 0 is cancelled']) assert.ok(e.message.includes(s), `"${s}" in: ${e.message}`);
    assert.deepEqual([e.outOfGas, e.reverted], [true, true]);
    const p = loadPlan(planFile);
    const entry = p.sent.find((s) => s.what.startsWith('fill #1'));
    assert.deepEqual([entry.status, entry.gasUsed, entry.gasLimit], ['reverted', (FILL_GAS - left).toString(), FILL_GAS.toString()]);
    assert.deepEqual(p.fills, []);
    assert.equal(chain.head.state.auctions[0].open, false);
  }
});

test('runTrade: a fill mined as a revert for another reason, far below its limit, does not say out of gas', async () => {
  const { chain, ctx } = await setup();
  // The owner takes the bidder off the list between the simulation and the block.
  const base = chain.wallet(OWNER);
  ctx.bidderWallet = { account: base.account, async writeContract(req) { if (req.functionName === 'fill') chain.send(OWNER, { address: V, functionName: 'setBidder', args: [OWNER, false] }); return base.writeContract(req); } };
  const e = await rejection(trade(ctx));
  assert.match(e.message, /reverted on chain \(tx 0x[0-9a-f]{64}, block \d+, gasUsed 50000\); auction 0 is cancelled$/);
  assert.doesNotMatch(e.message, /out of gas/);
  assert.equal(e.outOfGas, undefined);
});

test('settleSent: an earlier fill that ran out of gas is named so on the re-run; an entry without a recorded limit reads as before', async () => {
  for (const withLimit of [true, false]) {
    const { chain, ctx, planFile } = await setup();
    const id = openAuction(chain);
    chain.gasNeed = needForFill(FILL_GAS + 1n);
    const { hash, receipt } = chain.send(OWNER, { address: V, functionName: 'fill', args: [id, 100n * U], gas: FILL_GAS });
    assert.equal(receipt.status, 'reverted');
    ctx.plan.sent = [{ what: 'fill #1 (auction 0)', call: 'fill(…)', hash, sentAt: '2026-10-02T07:00:00.000Z', ...(withLimit ? { gasLimit: FILL_GAS.toString() } : {}) }];
    await settleSent(ctx);
    const note = withLimit ? ` (out of gas: it used its gas limit of ${FILL_GAS})` : '';
    assert.deepEqual(ctx.lines, [`  earlier tx ${hash} (fill #1 (auction 0)) was mined in block ${receipt.blockNumber}, reverted${note} — recorded in "sent"`]);
    assert.equal(loadPlan(planFile).sent[0].status, 'reverted');
  }
});

test('settleSent: an earlier fill mined with success that used its whole limit does not read as out of gas', async () => {
  const { chain, ctx } = await setup();
  const id = openAuction(chain);
  chain.gasNeed = needForFill(FILL_GAS);
  const { hash, receipt } = chain.send(OWNER, { address: V, functionName: 'fill', args: [id, 100n * U], gas: FILL_GAS });
  assert.deepEqual([receipt.status, receipt.gasUsed], ['success', FILL_GAS]);
  ctx.plan.sent = [{ what: 'fill #1 (auction 0)', call: 'fill(…)', hash, sentAt: '2026-10-02T07:00:00.000Z', gasLimit: FILL_GAS.toString() }];
  await settleSent(ctx);
  assert.deepEqual(ctx.lines, [`  earlier tx ${hash} (fill #1 (auction 0)) was mined in block ${receipt.blockNumber}, success — recorded in "sent"`]);
});
