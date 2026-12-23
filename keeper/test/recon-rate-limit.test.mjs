/**
 * keeper/basket-recon.mjs on a node that turns requests away ("over rate
 * limit", JSON-RPC -32016 with HTTP 429, as GIWA's public endpoint answers
 * past its limit). Whole trades with a private-key signer through viem's HTTP
 * client, against keeper/test/fake-rpc.mjs on 127.0.0.1: no network, no real
 * key.
 *
 *   node --test keeper/test/recon-rate-limit.test.mjs
 */
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createWalletClient, getAddress, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { savePlan, loadPlan, toRefPrice, readVault, makeReader, chainFor, VAULT_ABI } from '../basket-plan.mjs';
import { READ_TIMING, READ_WAIT_MS, READ_STEP_MS } from '../readback.mjs';
import { patientHttp, newPatience } from '../patient-http.mjs';
import { call, runTrade, stageVerify, GAS } from '../basket-recon.mjs';
import { FakeChain } from './fake-chain.mjs';
import { startNode, OVER_RATE_LIMIT } from './fake-rpc.mjs';
import { ownClock } from './own-clock.mjs';

const RECON = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'basket-recon.mjs');
const PK = `0x${'11'.repeat(32)}`; // a throwaway key
const KEEPER = privateKeyToAccount(PK);
const V = getAddress('0x3333333333333333333333333333333333333333');
const AAA = getAddress('0x1111111111111111111111111111111111111111');
const BBB = getAddress('0x2222222222222222222222222222222222222222');
const U = 10n ** 8n; // one token at 8 decimals
const lc = (a) => a.toLowerCase();
const TRADE = { seq: 1, sell: 'AAA', sellAddress: AAA, buy: 'BBB', buyAddress: BBB, sellAmount: (100n * U).toString(), duration: 1800, drain: false };
/** An auction whose fair window is short: aim 194 s after the open, last second 200, so our fill has to leave within 1 s of the aim. */
const SHORT = { ...TRADE, duration: 300 };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recon-limit-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
let clock;
beforeEach((t) => {
  Object.assign(READ_TIMING, { waitMs: READ_WAIT_MS, stepMs: READ_STEP_MS });
  clock = ownClock(t.mock); // of the tool and of the node: no wait takes real time
});

function newChain() {
  const c = new FakeChain({
    vault: V, owner: KEEPER.address,
    assets: [
      { address: AAA, symbol: 'mAAA', decimals: 8, balance: 1_000n * U, ref: toRefPrice(10, 8), registry: true },
      { address: BBB, symbol: 'mBBB', decimals: 8, balance: 5_000n * U, ref: toRefPrice(2, 8), registry: true },
    ],
  });
  c.head.state.biddingOpen = true;
  c.head.state.balances[lc(BBB)][lc(KEEPER.address)] = 10n ** 15n;
  return c;
}
let files = 0;
function planFile(chain, trades = []) {
  const f = path.join(dir, `plan-${files++}.json`);
  savePlan(f, {
    index: 'qdefi', date: new Date().toISOString().slice(0, 10), chainId: 91342, vault: V,
    block: { number: chain.head.number.toString(), timestamp: chain.head.timestamp.toString() },
    registry: [{ symbol: 'AAA', address: AAA, planRefPrice: toRefPrice(10, 8).toString() }, { symbol: 'BBB', address: BBB, planRefPrice: toRefPrice(2, 8).toString() }],
    adds: [], removes: [], announceTuple: null, announce: null, decisionSha256: null, notes: [], trades, fills: [], finalize: [], firstPrices: [], targets: [],
    policy: { duration: 1800, minTradeUsd: 1, tolerancePoints: 5 },
  });
  return f;
}

/** One trade (or `run(ctx)`) on a fresh chain. `turnAway(request, lines,
 *  chain)` as in fake-rpc.mjs, with the tool's log so far; `plain`: with
 *  viem's own transport, as the tool was before. */
async function trade({ turnAway = () => null, plain = false, t = TRADE, fill = 'fair', prepare = () => {}, run = async (ctx) => runTrade(ctx, await readVault(ctx.reader, V), t, 1) } = {}) {
  const chain = newChain();
  prepare(chain);
  const lines = [];
  const log = (m) => lines.push(m);
  const node = await startNode(chain, { turnAway: (q) => (/^(evm|web3)_/.test(q.method) ? null : turnAway(q, lines, chain)) });
  const patience = newPatience();
  const transport = plain ? http(node.url) : patientHttp(node.url, { state: patience, log });
  const wallet = createWalletClient({ account: KEEPER, chain: chainFor(node.url), transport });
  const f = planFile(chain);
  const ctx = {
    o: { index: 'qdefi', fill, fairWindowBps: 10, refDriftTol: 0.05, warp: true, faucet: true, maxFaucetCalls: 60, maxRounds: 3 },
    log, plan: loadPlan(f), planFile: f, live: true, hook: null, devNode: true, pendingThisRun: new Set(), floor: 0n, receipts: new Map(), events: null, patience,
    keeperAddr: KEEPER.address, keeperWallet: wallet, bidderAddr: KEEPER.address, bidderWallet: wallet,
  };
  let error = null;
  try {
    ctx.reader = await makeReader(node.url, { paceMs: 0, transport });
    ctx.pc = ctx.reader.publicClient;
    await run(ctx);
  } catch (e) { error = e; }
  await node.close();
  return {
    error, chain, plan: ctx.plan, node, lines, patience, sent: chain.sent.map((s) => s.functionName),
    open: chain.head.state.auctions.filter((a) => a.open).length, offersOf: (fn) => node.offers.filter((o) => o.fn === fn),
  };
}
const isRefused = (e) => e?.constructor?.name === 'Refused';

/** Turns away each distinct request the first time it is made. */
function onceEach() {
  const seen = new Set();
  return (q) => {
    const k = JSON.stringify([q.method, q.params]);
    if (seen.has(k)) return null;
    seen.add(k);
    return OVER_RATE_LIMIT;
  };
}
const gaveUp = (lines) => lines.some((l) => /not asked again/.test(l));
/** Turns away what `which` picks, from the first request `from` picks until the tool gives up on one. */
function toTheEnd(which, from = which) {
  let on = false;
  return (q, lines) => {
    if (from(q)) on = true;
    return on && !gaveUp(lines) && which(q) ? OVER_RATE_LIMIT : null;
  };
}
const theCall = (fn) => (q) => q.method === 'eth_call' && q.fn === fn;
/** The factor is the last read before our fill. */
const factorRead = theCall('curveFactorBps');

const TO_OPEN = ['setRefPrice', 'setRefPrice', 'openAuction'];
const SESSION = [...TO_OPEN, 'setRefPrice', 'setRefPrice', 'fill'];
const CANCELLED = [...TO_OPEN, 'setRefPrice', 'setRefPrice', 'cancelAuction'];

test('every request of a trade turned away once: the same signed transactions as with a node that answers, each taken once', async () => {
  for (const [fill, session] of [['fair', SESSION], ['natural', ['openAuction', 'setRefPrice', 'setRefPrice', 'fill']]]) {
    const good = await trade({ fill });
    assert.equal(good.error, null);
    assert.deepEqual(good.sent, session);
    assert.equal(good.patience.waits, 0);
    assert.ok(!good.lines.some((l) => /turned/.test(l)));

    const away = await trade({ fill, turnAway: onceEach() });
    assert.equal(away.error, null, away.error?.message);
    const n = away.node.requests.filter((q) => q.away).length;
    assert.ok(n >= 30, `${n} requests turned away`);
    assert.equal(away.patience.waits, n);
    assert.deepEqual(away.chain.sent, good.chain.sent); // hash, sender, arguments, gas limit
    assert.deepEqual(away.node.offers.map((o) => o.taken), session.flatMap(() => [false, true]));
    for (let i = 0; i < away.node.offers.length; i += 2) assert.equal(away.node.offers[i].raw, away.node.offers[i + 1].raw);
    assert.deepEqual(away.plan.fills.map((x) => x.fillTx), good.plan.fills.map((x) => x.fillTx));
    assert.equal(away.plan.sent.length, session.length);
    assert.ok(away.plan.sent.every((x) => x.status === 'success'));
    assert.equal(away.open, 0);
    assert.equal(away.patience.sendBy, null); // a fill's moment is not left behind for the next call
  }
});

test('control — with viem\'s own transport, one or two refusals of the fill\'s simulation cancel a good auction and stop', async () => {
  // Two: the simulation without the gas limit follows at once, inside the same closed window.
  for (const n of [1, 2]) {
    const first = () => { let left = n; return (q) => (theCall('fill')(q) && left-- > 0 ? OVER_RATE_LIMIT : null); };
    const before = await trade({ plain: true, turnAway: first() });
    assert.ok(isRefused(before.error));
    assert.match(before.error.message, /auction 0 is cancelled/);
    assert.deepEqual(before.sent, CANCELLED);
    const now = await trade({ turnAway: first() });
    assert.equal(now.error, null);
    assert.deepEqual(now.sent, SESSION);
  }
});

test('any request of our fill turned away to the end of the time: the fill is not sent, its auction is cancelled, the run stops', async () => {
  READ_TIMING.waitMs = 60;
  for (const method of ['eth_blockNumber', 'eth_call', 'eth_getTransactionCount', 'eth_sendRawTransaction']) {
    const r = await trade({ turnAway: toTheEnd((q) => q.method === method && !factorRead(q), factorRead) });
    assert.ok(isRefused(r.error), `${method}: ${r.error?.message}`);
    assert.match(r.error.message, new RegExp(`^fill #1 \\(auction 0\\): fill\\(0, 10000000000\\) is not sent — the node turned ${method} away \\d+ time\\(s\\) over \\d+ s \\(over rate limit\\); auction 0 is cancelled$`));
    assert.deepEqual(r.sent, CANCELLED, method);
    assert.equal(r.open, 0, method);
    assert.equal(r.plan.fills.length, 0, method);
    assert.equal(r.plan.sent.length, CANCELLED.length, method); // the fill is not in the list of what was sent
    assert.equal(r.offersOf('fill').filter((o) => o.taken).length, 0, method);
    assert.equal(r.node.requests.filter(theCall('fill')).length, method === 'eth_blockNumber' ? 0 : r.node.requests.filter((q) => theCall('fill')(q) && q.away).length + (method === 'eth_call' ? 0 : 1), `${method}: no second simulation`);
  }
});

test('the fill\'s signed transaction fails in a way that leaves it open: offered once, thrown as it is, nothing cancelled', async () => {
  const lost = { http: 502, body: 'bad gateway' };
  for (const [what, answer, mined] of [['taken, the answer lost', { ...lost, after: true }, true], ['not taken', lost, false], ['turned away first, then taken, the answer lost', { ...lost, after: true, second: true }, true]]) {
    let n = 0;
    const r = await trade({
      turnAway: (q) => {
        if (q.method !== 'eth_sendRawTransaction' || q.fn !== 'fill') return null;
        n++;
        return answer.second && n === 1 ? OVER_RATE_LIMIT : answer;
      },
    });
    assert.ok(r.error && !isRefused(r.error), what);
    assert.doesNotMatch(r.error.message, /not sent|cancelled/, what);
    assert.equal(r.offersOf('fill').length, answer.second ? 2 : 1, what);
    assert.equal(new Set(r.offersOf('fill').map((o) => o.raw)).size, 1, what);
    assert.deepEqual(r.sent, mined ? SESSION : SESSION.slice(0, 5), what);
  }
});

test('the node took a transaction and answers its first offer with "already known" or a used nonce: sent once, recorded, the trade goes on', async () => {
  for (const message of ['already known', 'nonce too low: next nonce 3, tx nonce 2']) {
    for (const fn of ['openAuction', 'fill']) {
      let n = 0;
      const r = await trade({ turnAway: (q) => (q.method === 'eth_sendRawTransaction' && q.fn === fn && ++n === 1 ? { http: 200, error: { code: -32000, message }, after: true } : null) });
      assert.equal(r.error, null, `${fn}, ${message}: ${r.error?.message}`);
      assert.deepEqual(r.sent, SESSION);
      assert.equal(r.offersOf(fn).length, 1);
      assert.equal(r.plan.sent.length, SESSION.length);
      assert.equal(r.open, 0);
    }
  }
});

// Two equal calls in a row: the bidder needs 510 of the token it buys with, and faucet() gives 300.
const twoFaucets = (c) => { c.head.state.balances[lc(BBB)][lc(KEEPER.address)] = 0n; c.head.state.faucet[lc(BBB)] = 300n * U; };
const NONCE_0 = { http: 200, body: '{"jsonrpc":"2.0","id":1,"result":"0x0"}' };

test('the second of two equal calls signed under the nonce of the first (read from a node that is behind): signed again, both are sent', async () => {
  for (const message of ['nonce too low: next nonce 1, tx nonce 0', 'already known']) {
    let behind = 0;
    const r = await trade({
      prepare: twoFaucets,
      turnAway: (q, lines, chain) => {
        if (chain.sent.length !== 1) return null;
        if (q.method === 'eth_getTransactionCount' && !behind++) return NONCE_0;
        return q.method === 'eth_sendRawTransaction' && q.nonce === 0 ? { http: 200, error: { code: -32000, message } } : null;
      },
    });
    assert.equal(r.error, null, `${message}: ${r.error?.message}`);
    assert.ok(behind);
    assert.deepEqual(r.sent, ['faucet', 'faucet', ...SESSION]);
    assert.equal(r.offersOf('faucet').length, 3);
    assert.equal(new Set(r.offersOf('faucet').map((o) => o.raw)).size, 2); // the second was offered as the very bytes of the first
    assert.equal(new Set(r.plan.sent.map((s) => s.hash)).size, r.sent.length); // each call has a transaction of its own
  }
});

test('the same, and the call signed again is turned away to the end: it is not sent, and the message says so', async () => {
  let behind = 0;
  const r = await trade({
    prepare: twoFaucets,
    turnAway: (q, lines, chain) => {
      if (chain.sent.length !== 1 || q.method !== 'eth_getTransactionCount' || gaveUp(lines)) return null;
      if (!behind++) return NONCE_0;
      READ_TIMING.waitMs = 60;
      return OVER_RATE_LIMIT;
    },
  });
  assert.ok(isRefused(r.error), r.error?.message);
  assert.match(r.error.message, /^faucet BBB 2\/2: faucet\(\) is not sent — the node turned eth_getTransactionCount away/);
  assert.deepEqual(r.sent, ['faucet']);
  assert.equal(r.plan.sent.length, 1);
});

test('a transaction marked "dropped" in the plan is sent again as it was, with the same hash', async () => {
  const hashes = (r) => r.plan.sent.map((s) => s.hash);
  const good = await trade();
  const again = await trade({ run: async (ctx) => { ctx.plan.sent = [{ ...good.plan.sent[0], status: 'dropped' }]; return runTrade(ctx, await readVault(ctx.reader, V), TRADE, 1); } });
  assert.equal(again.error, null, again.error?.message);
  assert.deepEqual(again.sent, SESSION);
  assert.deepEqual(hashes(again), [hashes(good)[0], ...hashes(good)]);
});

test('another signer takes the nonce of our fill, and the one signed again is turned away to the end: not sent, the auction is cancelled', async () => {
  let n = 0;
  const r = await trade({
    turnAway: (q, lines, chain) => {
      if (q.method !== 'eth_sendRawTransaction' || q.fn !== 'fill' || gaveUp(lines)) return null;
      if (++n > 1) { READ_TIMING.waitMs = 60; return OVER_RATE_LIMIT; }
      chain.send(KEEPER.address, { address: BBB, functionName: 'approve', args: [AAA, 1n] }); // with our key, from elsewhere
      return null; // the node itself refuses ours: its nonce is used now
    },
  });
  assert.ok(isRefused(r.error), r.error?.message);
  assert.match(r.error.message, /^fill #1 .* is not sent — the node turned eth_sendRawTransaction away .*; auction 0 is cancelled$/);
  assert.equal(new Set(r.offersOf('fill').map((o) => o.nonce)).size, 2); // signed again, under the next nonce
  assert.deepEqual(r.sent, [...SESSION.slice(0, 5), 'approve', 'cancelAuction']);
  assert.equal(r.open, 0);
});

test('a send the node may have, and then no answer to the end, is not called "not sent"', async () => {
  const chain = newChain();
  const patience = newPatience();
  const marked = Object.assign(new Error('over rate limit'), { turnedAway: { method: 'eth_sendRawTransaction', times: 31, ms: 30_000, why: 'over rate limit' } });
  for (const passedOn of [true, false]) {
    const wallet = { account: KEEPER.address, async writeContract() { if (passedOn) patience.offered++; throw Object.assign(new Error('wrapped'), { cause: marked }); } };
    const f = planFile(chain);
    const ctx = { o: {}, log: () => {}, plan: loadPlan(f), planFile: f, live: true, floor: 0n, receipts: new Map(), patience, pc: chain.client(), keeperAddr: KEEPER.address, keeperWallet: wallet, bidderAddr: KEEPER.address, bidderWallet: wallet };
    const e = await call(ctx, { who: 'keeper', to: V, abi: VAULT_ABI, functionName: 'setRefPrice', args: [AAA, toRefPrice(10, 8)], gas: GAS.post, what: 'post' }).then(() => null, (x) => x);
    assert.equal(isRefused(e), !passedOn);
    assert.equal(/is not sent/.test(e.message), !passedOn);
    assert.equal(loadPlan(f).sent, undefined);
  }
});

test('a request before the open turned away to the end: nothing is open; a re-post after the open: the auction stays open for the next run, as before', async () => {
  READ_TIMING.waitMs = 60;
  const post = await trade({ turnAway: toTheEnd(theCall('setRefPrice')) });
  assert.ok(isRefused(post.error));
  assert.match(post.error.message, /^re-post AAA at the open \(same value\): setRefPrice\(.*\) is not sent — the node turned eth_call away/);
  assert.deepEqual(post.sent, []);
  const open = await trade({ turnAway: toTheEnd((q) => q.method === 'eth_sendRawTransaction' && q.fn === 'openAuction') });
  assert.ok(isRefused(open.error));
  assert.match(open.error.message, /^open auction #1: openAuction\(.*\) is not sent — the node turned eth_sendRawTransaction away/);
  assert.deepEqual(open.sent, TO_OPEN.slice(0, 2));
  assert.equal(open.open, 0);
  let opened = false;
  const later = await trade({ turnAway: toTheEnd(theCall('setRefPrice'), (q) => { if (q.fn === 'openAuction') opened = true; return opened && theCall('setRefPrice')(q); }) });
  assert.ok(isRefused(later.error));
  assert.match(later.error.message, /^re-post AAA \(same value\): .* is not sent/);
  assert.deepEqual(later.sent, TO_OPEN);
  assert.equal(later.open, 1);
});

test('the cancel turned away as well: the stop says that the auction is open and to cancel it by hand', async () => {
  READ_TIMING.waitMs = 60;
  const r = await trade({ turnAway: (q) => (theCall('fill')(q) || theCall('cancelAuction')(q) ? OVER_RATE_LIMIT : null) });
  assert.ok(isRefused(r.error));
  assert.match(r.error.message, /^fill #1 .* is not sent — the node turned eth_call away .*; auction 0 could not be cancelled before this stop \(cancel auction 0 \(our fill was refused\): cancelAuction\(0\) is not sent — the node turned eth_call away .*\) — treat it as still open to other bidders: cancel it by hand$/);
  assert.deepEqual(r.sent, SESSION.slice(0, 5));
});

test('the receipt of a fill: a refusal longer than one bound is waited out; one that does not end leaves the hash in the plan and nothing cancelled', async () => {
  READ_TIMING.waitMs = 60;
  const NO_RECEIPT = /no receipt yet for 0x[0-9a-f]{64} .* waiting again$/;
  const until = (answered) => { let on = false; return (q, lines) => { if (q.method === 'eth_sendRawTransaction' && q.fn === 'fill') on = true; return on && q.method === 'eth_getTransactionReceipt' && !answered(lines) ? OVER_RATE_LIMIT : null; }; };
  const late = await trade({ turnAway: until((lines) => lines.some((l) => NO_RECEIPT.test(l))) });
  assert.equal(late.error, null, late.error?.message);
  assert.deepEqual(late.sent, SESSION);
  assert.equal(late.lines.filter((l) => NO_RECEIPT.test(l)).length, 1);
  const never = await trade({ turnAway: until(() => false) });
  assert.match(never.error.message, /was sent but no receipt came back after 3 waits/);
  assert.deepEqual(never.sent, SESSION);
  assert.equal(never.plan.sent.at(-1).hash, never.chain.sent.at(-1).hash);
  assert.equal(never.plan.sent.at(-1).status, undefined);
});

test('a revert is thrown at once, as before: no wait, the same two simulations', async () => {
  const budget = (c) => { c.lossAnchors = { [lc(AAA)]: toRefPrice(11, 8), [lc(BBB)]: toRefPrice(2, 8) }; c.lossCap = 0n; };
  for (const plain of [false, true]) {
    const r = await trade({ plain, prepare: budget });
    assert.ok(isRefused(r.error));
    assert.match(r.error.message, /^fill #1 .* would revert as .* — DailyBudgetExceeded .*; auction 0 is cancelled$/);
    assert.equal(r.node.requests.filter(theCall('fill')).length, 2);
    assert.equal(r.patience.waits, 0);
    assert.deepEqual(r.sent, CANCELLED);
  }
});

// --------------------------------------------------- the time a fill has
test('no wait inside the fill\'s call goes on past the end of its window: cancelled and stopped, long before the bound', async () => {
  const away = toTheEnd(theCall('fill'));
  const r = await trade({
    t: SHORT,
    turnAway: (q, lines) => {
      const answer = away(q, lines);
      if (answer) clock.pass(1);
      return answer;
    },
  });
  assert.ok(isRefused(r.error));
  assert.match(r.error.message, /is not sent — the node turned eth_call away 2 time\(s\) over 1 s \(over rate limit\), and no time is left in the auction's window; auction 0 is cancelled$/);
  assert.deepEqual(clock.waits, [999]); // one, for the rest of the second
  assert.deepEqual(r.sent, CANCELLED);
});

const HELD_BACK = /^fill #1 .* is not sent — the run had to wait for the node, and no time is left in the auction's window; auction 0 is cancelled$/;
test('a wait that ends too late: the fill is not sent although the node answers again', async () => {
  READ_TIMING.stepMs = 100;
  let n = 0;
  const r = await trade({
    t: SHORT,
    turnAway: (q) => {
      if (!theCall('fill')(q)) return null;
      if (++n === 1) return OVER_RATE_LIMIT;
      clock.pass(901); // the answer comes 1 ms after the second that the fill has
      return null;
    },
  });
  assert.ok(isRefused(r.error));
  assert.match(r.error.message, HELD_BACK);
  assert.equal(n, 2);
  assert.deepEqual(r.offersOf('fill'), []);
  assert.deepEqual(r.sent, CANCELLED);
});

test('a wait, then a slow answer to any request before the send: the fill is not passed to the node past its moment', async () => {
  READ_TIMING.stepMs = 100;
  for (const method of ['eth_getTransactionCount', 'eth_maxPriorityFeePerGas']) {
    let n = 0;
    const r = await trade({
      t: SHORT,
      turnAway: (q) => {
        if (theCall('fill')(q) && ++n === 1) return OVER_RATE_LIMIT;
        if (n > 0 && q.method === method) clock.pass(901);
        return null;
      },
    });
    assert.ok(isRefused(r.error), `${method}: ${r.error?.message}`);
    assert.match(r.error.message, HELD_BACK, method);
    assert.deepEqual(r.offersOf('fill'), [], method);
    assert.deepEqual(r.sent, CANCELLED, method);
  }
});

test('a run that did not wait for the node since the open is not held to that moment: a slow answer is followed by the fill, as before', async () => {
  for (const waits of [0, 1]) { // 1: before the open
    let left = waits;
    const r = await trade({
      t: SHORT,
      turnAway: (q) => {
        if (theCall('setRefPrice')(q) && left-- > 0) return OVER_RATE_LIMIT;
        if (theCall('fill')(q)) clock.pass(1_001);
        return null;
      },
    });
    assert.equal(r.error, null, r.error?.message);
    assert.deepEqual(r.sent, SESSION);
    assert.equal(r.patience.waits, waits);
  }
});

test('--fill natural: our fill has the whole auction, not the fair window', async () => {
  let late = false;
  let left = 1;
  const r = await trade({
    t: SHORT, fill: 'natural',
    turnAway: (q, lines, chain) => {
      if (!late && chain.sent.some((x) => x.functionName === 'openAuction')) { late = true; chain.mine(() => {}, { dt: 210n }); } // past the fair window
      return theCall('fill')(q) && left-- > 0 ? OVER_RATE_LIMIT : null;
    },
  });
  assert.equal(r.error, null, r.error?.message);
  assert.deepEqual(r.sent, ['openAuction', 'setRefPrice', 'setRefPrice', 'fill']);
  assert.ok(r.plan.fills[0].elapsed > 205);
});

test('a wait before the factor is read used up the window: the auction is cancelled and opened again, as for a missed window', async () => {
  let left = 1; // refusal, with a wait of 1 s after it
  let opened = false;
  const r = await trade({
    t: SHORT,
    turnAway: (q) => {
      if (q.fn === 'openAuction') opened = true;
      if (!opened || !theCall('setRefPrice')(q)) return null;
      if (left-- <= 0) return null;
      clock.pass(1); // so the wait ends 1 ms after the second that the fill has
      return OVER_RATE_LIMIT;
    },
  });
  assert.equal(r.error, null, r.error?.message);
  assert.deepEqual(r.sent, [...CANCELLED, ...SESSION]);
  assert.ok(r.lines.some((l) => /factor 100\d\d, but after a wait for the node its window ends before a fill can be mined — too late for a fair fill; cancelling auction 0 and reopening$/.test(l)));
  assert.equal(r.plan.fills.length, 1);
  assert.equal(r.plan.fills[0].auctionId, '1');
});

// ------------------------------------------------- a simulation outside call()
test('verify: a redeem simulation that is turned away to the end is not called a revert', async () => {
  READ_TIMING.waitMs = 60;
  const verify = (turnAway) => trade({ run: stageVerify, turnAway, prepare: (c) => { c.head.state.shares[lc(KEEPER.address)] = 10n ** 18n; } });
  const redeem = (r) => r.plan.verify.fails.filter((x) => /redeem/.test(x));
  const away = redeem(await verify((q) => (theCall('redeem')(q) ? OVER_RATE_LIMIT : null)));
  assert.equal(away.length, 1);
  assert.match(away[0], /^redeem simulation not answered: the node turned eth_call away \d+ time\(s\) over \d+ s \(over rate limit\) — run verify again$/);
  assert.match(redeem(await verify())[0], /^redeem simulation reverted: /); // the fake vault has no redeem
});

// ------------------------------------------------------------ the command
test('the command itself, live with a key: the reader and the signer both ask again', async ({ mock }) => {
  mock.restoreAll(); // the command is a process of its own, on the real clock
  const chain = newChain();
  const left = new Set(['eth_chainId', 'eth_call fill', 'eth_sendRawTransaction fill']);
  const node = await startNode(chain, { clientVersion: 'anvil/v1.0', turnAway: (q) => (left.delete(q.fn && q.method !== 'eth_chainId' ? `${q.method} ${q.fn}` : q.method) ? OVER_RATE_LIMIT : null) });
  const f = planFile(chain, [TRADE]);
  const env = { ...process.env, KEEPER_PK: PK };
  delete env.BIDDER_PK;
  const run = spawn(process.execPath, [RECON, '--index', 'qdefi', '--stage', 'auctions', '--plan', f, '--rpc', node.url, '--live', '--warp', '--pace-ms', '0'], { env });
  let out = '';
  run.stdout.on('data', (d) => { out += d; });
  run.stderr.on('data', (d) => { out += d; });
  const code = await new Promise((r) => run.on('close', r));
  await node.close();
  assert.equal(code, 0, out);
  assert.equal(left.size, 0);
  for (const m of ['eth_chainId', 'eth_call', 'eth_sendRawTransaction']) assert.match(out, new RegExp(`\\(the node turned ${m} away 1 time\\(s\\) — over rate limit; answered after`));
  assert.deepEqual(chain.sent.map((s) => s.functionName), SESSION);
  assert.equal(loadPlan(f).fills.length, 1);
  assert.doesNotMatch(out, new RegExp(PK.slice(2)));
});

test('basket-recon.mjs makes no client of its own with viem\'s transport', () => {
  const src = fs.readFileSync(RECON, 'utf8');
  assert.doesNotMatch(src, /\bhttp\(/);
  assert.equal(src.match(/createWalletClient\(\{/g).length, src.match(/createWalletClient\(\{[^}]*, transport \}\)/g).length);
});
