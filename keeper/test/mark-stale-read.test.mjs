/**
 * keeper/basket-mark.mjs markBasket on a load-balanced RPC: a read or a
 * simulation made after one of its own transactions must not be answered from
 * the state before it. On 2026-12-21 the second step of a reference
 * (54227000 → 46147177 → 40670250) was simulated at `latest` and refused with
 * NavMoveTooLarge, although it was inside the band of the reference on the
 * chain; it is outside the band of the reference from before the first step.
 *
 * No network: a fake chain keeps every block's state. After each receipt the
 * next `lag` calls of each read method are answered by a node that lacks the
 * receipt's block:
 *   - at `latest`: the state one block earlier;
 *   - at a named block it lacks: "header not found", an empty answer, or — for
 *     the simulation of a function without a return value — success without
 *     having run the call (what GIWA's node does; keeper/basket-recon.mjs
 *     `simulate`).
 *
 *   node --test keeper/test/mark-stale-read.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BlockNotFoundError, createPublicClient, createWalletClient, custom, decodeFunctionData, defineChain, encodeErrorResult,
  encodeFunctionResult, getAddress, keccak256, numberToHex, parseAbi, parseTransaction, toFunctionSelector,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { markBasket } from '../basket-mark.mjs';
import { READ_TIMING } from '../readback.mjs';

const VAULT = getAddress(`0x${'a1'.repeat(20)}`);
const AKE = getAddress(`0x${'b2'.repeat(20)}`);
const UNI = getAddress(`0x${'c3'.repeat(20)}`);
const DAY = 20_808n; // 2026-12-21
const BAND = 2_500n;
const BAND_CODE = `0x${['refDayBandBps()', 'setRefPrices(address[],uint256[])'].map((s) => `63${toFunctionSelector(s).slice(2)}`).join('')}`;

function revert(errorName) {
  const e = new Error(`reverted: ${errorName}`);
  e.shortMessage = e.message;
  e.cause = { name: 'ContractFunctionRevertedError', data: { errorName } };
  return e;
}
const headerNotFound = () => Object.assign(new Error('RPC Request failed.'), { shortMessage: 'RPC Request failed.', details: 'header not found' });
const zeroData = (fn) => new Error(`The contract function "${fn}" returned no data ("0x").`);

/** The contract's two checks on one reference post, applied to `state`. */
function setRef(state, banded, asset, price) {
  const ref = state.refs[asset];
  if (!ref) throw revert('NotRegistryAsset');
  const span = (ref.price * 1_500n) / 10_000n;
  if (price > ref.price + span || price < ref.price - span) throw revert('NavMoveTooLarge');
  if (banded) {
    if (ref.anchorDay !== DAY) Object.assign(ref, { anchor: ref.price, anchorDay: DAY });
    const drift = (ref.anchor * BAND) / 10_000n;
    if (price > ref.anchor + drift || price < ref.anchor - drift) throw revert('RefDriftTooLarge');
  }
  ref.price = price;
}

/** `afterTx(chain, n)` runs after the n-th transaction (another sender's posts).
 *  `lag` is a number, or a function of n: the lagging calls after the n-th
 *  receipt. `catchUpAt`: the node catches up when it is first asked to
 *  simulate that function. */
function fakeChain({ banded, refs, nav = 1_000_000n, lag = 0, afterTx = null, emptyCode = 0, catchUpAt = null }) {
  const blocks = [{ nav, refs: Object.fromEntries(Object.entries(refs).map(([a, price]) => [a, { price, anchor: 0n, anchorDay: 0n }])) }];
  const base = 1_000n;
  const lagLeft = {};
  const receipts = new Map();
  let floor = 0n; // the highest receipt block handed out
  const chain = { sent: [], unpinned: [], estimates: [], codeReads: 0, price: (a) => blocks.at(-1).refs[a].price };
  const head = () => base + BigInt(blocks.length - 1);

  chain.mine = (change) => {
    const next = structuredClone(blocks.at(-1));
    change(next);
    blocks.push(next);
  };
  const apply = (state, { functionName, args }) => {
    if (functionName === 'setNav') state.nav = args[0];
    else if (functionName === 'setRefPrice') setRef(state, banded, ...args);
    else if (functionName === 'setRefPrices' && banded) args[0].forEach((a, i) => setRef(state, banded, a, args[1][i]));
    else throw new Error(`fake vault: ${functionName}`);
  };
  /** The state the answering node has for this call, or null when it lacks the block. */
  const answer = (method, blockNumber) => {
    if (floor > 0n && !(blockNumber >= floor)) chain.unpinned.push(method);
    let nodeHead = head();
    if (lagLeft[method] > 0) {
      lagLeft[method]--;
      nodeHead = floor - 1n;
    }
    const at = blockNumber ?? nodeHead;
    return at > nodeHead ? null : { number: at, state: blocks[Number(at - base)] };
  };
  const tryCall = (state, call) => apply(structuredClone(state), call);

  const publicClient = {
    async getBlockNumber() {
      if (lagLeft.getBlockNumber > 0) {
        lagLeft.getBlockNumber--;
        return floor - 1n;
      }
      return head();
    },
    async getBlock({ blockNumber } = {}) {
      const got = answer('getBlock', blockNumber);
      if (!got) throw new BlockNotFoundError({ blockNumber });
      return { number: got.number, timestamp: DAY * 86_400n + got.number };
    },
    async getCode({ blockNumber }) {
      if (chain.codeReads++ < emptyCode) return undefined;
      return answer('getCode', blockNumber) ? (banded ? BAND_CODE : '0x6000') : undefined;
    },
    async readContract({ functionName, args = [], blockNumber }) {
      const got = answer('readContract', blockNumber);
      if (!got) throw zeroData(functionName);
      const { state } = got;
      switch (functionName) {
        case 'navPerShare': return state.nav;
        case 'assetCount': return BigInt(Object.keys(state.refs).length);
        case 'assets': return Object.keys(state.refs)[Number(args[0])];
        case 'inRemoval': return false;
        case 'refDayBandBps': return BAND;
        case 'refPrice': return state.refs[args[0]].price;
        case 'refAnchor': return [state.refs[args[0]].anchor, state.refs[args[0]].anchorDay, 0n];
        default: throw new Error(`fake vault: ${functionName}`);
      }
    },
    async simulateContract(call) {
      if (call.functionName === catchUpAt) {
        catchUpAt = null;
        for (const m of Object.keys(lagLeft)) lagLeft[m] = 0;
      }
      const got = answer('simulateContract', call.blockNumber);
      if (got) tryCall(got.state, call);
      return { result: undefined };
    },
    async estimateContractGas(call) {
      // viem prepares a local account's estimate with requests that name no block.
      assert.equal(typeof call.account, 'string', 'the estimate must get the bare address');
      chain.estimates.push(`${call.functionName} ${[call.args[0]].flat().map((a) => (a === AKE ? 'AKE' : 'UNI')).join('+')}`);
      const got = answer('estimateContractGas', call.blockNumber);
      if (!got) throw headerNotFound();
      tryCall(got.state, call);
      return 50_000n;
    },
    async waitForTransactionReceipt({ hash }) {
      const receipt = receipts.get(hash);
      floor = receipt.blockNumber;
      for (const m of ['getBlockNumber', 'getBlock', 'getCode', 'readContract', 'simulateContract', 'estimateContractGas']) lagLeft[m] = typeof lag === 'function' ? lag(chain.sent.length) : lag;
      return receipt;
    },
  };
  const wallet = {
    account: { type: 'local', address: getAddress(`0x${'d4'.repeat(20)}`) },
    async writeContract(call) {
      let status = 'success';
      const next = structuredClone(blocks.at(-1));
      try { apply(next, call); } catch { status = 'reverted'; }
      blocks.push(status === 'success' ? next : structuredClone(blocks.at(-1)));
      chain.sent.push({ fn: call.functionName, args: call.args, status });
      const hash = `0x${chain.sent.length.toString(16).padStart(64, '0')}`;
      receipts.set(hash, { status, blockNumber: head(), gasUsed: 50_000n });
      if (afterTx) afterTx(chain, chain.sent.length);
      return hash;
    },
  };
  return Object.assign(chain, { clients: { publicClient, wallet } });
}

/** Shortens the read bound for one test. */
function shortTiming(t, waitMs) {
  const saved = { ...READ_TIMING };
  Object.assign(READ_TIMING, { waitMs, stepMs: 1 });
  t.after(() => Object.assign(READ_TIMING, saved));
}

function mark(t, chain, { level = 100, members = ['AKE', 'UNI'], prices } = {}) {
  const keeperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-stale-'));
  t.after(() => fs.rmSync(keeperDir, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  return markBasket({
    index: 'qai',
    basket: { vault: VAULT, assets: { AKE: { address: AKE, decimals: 8 }, UNI: { address: UNI, decimals: 8 } } },
    level, navBase: 100, prices, members, reconstituted: false, dryRun: false, keeperDir, date: '2026-12-21', clients: chain.clients,
  });
}

const START = 54_227_000n;
const STEP_1 = 46_147_177n;
const STEP_2 = 40_670_250n;
const UNI_REF = 1_000_000_000n;
const REFS = { [AKE]: START, [UNI]: UNI_REF };
const AKE_BELOW_BAND = { AKE: 0.0038, UNI: 0.1 }; // clamped to 40670250, the day band's edge
const AKE_AT_STEP_2 = { AKE: 0.004067025, UNI: 0.1 };
const akePosts = (r) => r.posted.ref.AKE.map((x) => x.price);

test('day-band vault, lagging node: both steps of 2026-12-21 are posted, nothing refused', async (t) => {
  shortTiming(t, 2_000);
  const chain = fakeChain({ banded: true, refs: REFS, lag: 2 });
  const r = await mark(t, chain, { prices: AKE_BELOW_BAND });
  assert.deepEqual(r.refused, []);
  assert.deepEqual(akePosts(r), [String(STEP_1), String(STEP_2)]);
  assert.deepEqual(chain.sent.map((x) => [x.fn, x.status]), [['setRefPrices', 'success'], ['setRefPrices', 'success']]);
  assert.equal(chain.price(AKE), STEP_2);
});

test('vault without a day band, lagging node: both steps are posted, nothing refused', async (t) => {
  shortTiming(t, 2_000);
  const chain = fakeChain({ banded: false, refs: REFS, lag: 2 });
  const r = await mark(t, chain, { prices: AKE_AT_STEP_2 });
  assert.deepEqual(r.refused, []);
  assert.deepEqual(akePosts(r), [String(STEP_1), String(STEP_2)]);
  assert.ok(chain.sent.every((x) => x.fn === 'setRefPrice' && x.status === 'success'));
  assert.equal(chain.price(AKE), STEP_2);
});

for (const banded of [true, false]) {
  test(`after the first receipt (a setNav) every read and simulation names a block at or above it (day band: ${banded})`, async (t) => {
    shortTiming(t, 2_000);
    const chain = fakeChain({ banded, refs: REFS, lag: 2 });
    // UNI is no longer a member, so part (c) reads inRemoval after the posts.
    const r = await mark(t, chain, { level: 101, members: ['AKE'], prices: AKE_AT_STEP_2 });
    assert.equal(chain.sent[0].fn, 'setNav');
    assert.deepEqual(r.removes, ['UNI']);
    assert.equal(r.dayBand, banded ? 2500 : null);
    assert.deepEqual(akePosts(r), [String(STEP_1), String(STEP_2)]);
    assert.deepEqual(chain.unpinned, []);
  });
}

for (const lag of [0, 2]) {
  test(`a second step that is outside the band on the chain is still refused (${lag ? 'lagging' : 'fresh'} node)`, async (t) => {
    shortTiming(t, 2_000);
    // Another sender puts AKE back to its start right after the first round.
    const afterTx = (c, n) => { if (n === 1) c.mine((s) => { s.refs[AKE].price = START; }); };
    const chain = fakeChain({ banded: true, refs: REFS, lag, afterTx });
    await assert.rejects(mark(t, chain, { prices: AKE_BELOW_BAND }), (e) => {
      assert.match(e.message, /1 reference post\(s\) refused — AKE \(simulation: NavMoveTooLarge\)/);
      assert.deepEqual(e.result.refused.map((x) => [x.symbol, x.price]), [['AKE', String(STEP_2)]]);
      assert.deepEqual(e.result.posted.ref.UNI.map((x) => x.price), [String(UNI_REF)]);
      return true;
    });
    assert.equal(chain.sent.length, 1, 'the refused step is never sent');
  });
}

test('a node that never catches up: refused as that, not as NavMoveTooLarge; one simulation waits out the bound, later ones get one try', async (t) => {
  shortTiming(t, 20);
  const chain = fakeChain({ banded: true, refs: REFS, lag: Infinity });
  // Both assets need a second step: 1000000000 -> 851000000 -> 800000000.
  await assert.rejects(mark(t, chain, { prices: { AKE: 0.0038, UNI: 0.08 } }), (e) => {
    assert.match(e.message, /AKE \(simulation: the node did not catch up — simulation of setRefPrice at a block ≥ 1001: no answer after 1 read\(s\)/);
    assert.match(e.message, /UNI \(simulation: the node did not catch up — simulation of setRefPrice at a block ≥ 1001: no answer after 1 read\(s\)/);
    assert.doesNotMatch(e.message, /NavMoveTooLarge/);
    assert.deepEqual(e.result.refused.map((x) => x.symbol), ['AKE', 'UNI']);
    assert.deepEqual(akePosts(e.result), [String(STEP_1)]);
    return true;
  });
  assert.equal(chain.sent.length, 1);
  assert.ok(chain.estimates.filter((x) => x === 'setRefPrices AKE+UNI').length > 1, 'the batch is repeated up to the bound');
  assert.deepEqual(chain.estimates.filter((x) => x.startsWith('setRefPrice ')), ['setRefPrice AKE', 'setRefPrice UNI']);
});

test('a node that waits out the bound once and then catches up: after a successful simulation the next one gets the full bound again', async (t) => {
  shortTiming(t, 50);
  // Behind for the whole second batch; caught up for AKE's own simulation;
  // after AKE's receipt one call of each method lags, as usual.
  const chain = fakeChain({ banded: true, refs: REFS, lag: (n) => (n === 1 ? Infinity : 1), catchUpAt: 'setRefPrice' });
  const r = await mark(t, chain, { prices: { AKE: 0.0038, UNI: 0.08 } });
  assert.deepEqual(r.refused, []);
  assert.deepEqual(chain.sent.map((x) => x.fn), ['setRefPrices', 'setRefPrice', 'setRefPrice']);
  assert.deepEqual(chain.estimates.filter((x) => x.startsWith('setRefPrice ')), ['setRefPrice AKE', 'setRefPrice UNI', 'setRefPrice UNI']);
  assert.equal(chain.price(AKE), STEP_2);
  assert.equal(chain.price(UNI), 800_000_000n);
});

test('an empty code read before the first receipt is asked again, and the day band is seen', async (t) => {
  shortTiming(t, 2_000);
  const chain = fakeChain({ banded: true, refs: REFS, emptyCode: 1 });
  const r = await mark(t, chain, { prices: AKE_BELOW_BAND });
  assert.equal(chain.codeReads, 2);
  assert.equal(r.dayBand, 2500);
  assert.deepEqual(akePosts(r), [String(STEP_1), String(STEP_2)]);
});

test('a code read that stays empty stops the run, naming the read; nothing is sent', async (t) => {
  shortTiming(t, 20);
  const chain = fakeChain({ banded: true, refs: REFS, emptyCode: Infinity });
  await assert.rejects(mark(t, chain, { prices: AKE_BELOW_BAND }), /code at the vault 0x[0-9a-fA-F]{40} at latest: no answer after \d+ read\(s\).*eth_getCode answered empty/);
  assert.ok(chain.codeReads > 1);
  assert.equal(chain.sent.length, 0);
});

test('real viem clients with a local account: a node that answers eth_fillTransaction from one block behind cannot refuse the second step', async (t) => {
  shortTiming(t, 2_000);
  const abi = parseAbi([
    'function navPerShare() view returns (uint256)', 'function assetCount() view returns (uint256)', 'function assets(uint256) view returns (address)',
    'function refPrice(address) view returns (uint256)', 'function setRefPrice(address asset, uint256 price)', 'error NavMoveTooLarge()',
  ]);
  const prices = [START]; // the reference at block 1000, 1001, …
  const receipts = new Map();
  const requests = [];
  const fail = (code, message, data) => { throw Object.assign(new Error(message), { code, data }); };
  const run = (ref, data) => {
    const { functionName, args } = decodeFunctionData({ abi, data });
    if (functionName !== 'setRefPrice') return encodeFunctionResult({ abi, functionName, result: { navPerShare: 1_000_000n, assetCount: 1n, assets: AKE, refPrice: ref }[functionName] });
    const span = (ref * 1_500n) / 10_000n;
    if (args[1] > ref + span || args[1] < ref - span) fail(3, 'execution reverted', encodeErrorResult({ abi, errorName: 'NavMoveTooLarge' }));
    return '0x';
  };
  const at = (tag) => (tag === 'latest' ? prices.at(-1) : prices[Number(tag) - 1_000]);
  const request = async ({ method, params }) => {
    requests.push(method);
    switch (method) {
      case 'eth_chainId': return numberToHex(91342);
      case 'eth_blockNumber': return numberToHex(999 + prices.length);
      case 'eth_getCode': return '0x6000';
      case 'eth_call': return run(at(params[1]), params[0].data);
      case 'eth_estimateGas': run(at(params[1]), params[0].data); return numberToHex(50_000);
      case 'eth_getTransactionCount': return numberToHex(prices.length - 1);
      case 'eth_maxPriorityFeePerGas': return '0x1';
      case 'eth_getBlockByNumber': return { number: numberToHex(999 + prices.length), timestamp: numberToHex(DAY * 86_400n), baseFeePerGas: '0x64', transactions: [] };
      case 'eth_fillTransaction':
        if (!params[0].gas) run(prices.at(-2) ?? prices[0], params[0].data); // an estimate, one block behind
        return fail(-32601, 'the method eth_fillTransaction does not exist'); // a send (its gas is fixed)
      case 'eth_sendRawTransaction': {
        const hash = keccak256(params[0]);
        const price = decodeFunctionData({ abi, data: parseTransaction(params[0]).data }).args[1];
        prices.push(price);
        receipts.set(hash, 999 + prices.length);
        return hash;
      }
      case 'eth_getTransactionReceipt': return {
        transactionHash: params[0], blockNumber: numberToHex(receipts.get(params[0])), blockHash: `0x${'11'.repeat(32)}`, status: '0x1', gasUsed: '0xc350',
        cumulativeGasUsed: '0xc350', effectiveGasPrice: '0x65', logs: [], transactionIndex: '0x0', type: '0x2', from: AKE, to: VAULT,
      };
      default: return fail(-32601, `the method ${method} does not exist`);
    }
  };
  const chain = defineChain({ id: 91342, name: 'fake', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [] } } });
  const transport = custom({ request }, { retryCount: 0 });
  const clients = {
    publicClient: createPublicClient({ chain, transport, pollingInterval: 5 }),
    wallet: createWalletClient({ chain, transport, account: privateKeyToAccount(generatePrivateKey()) }),
  };
  const keeperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-stale-'));
  t.after(() => fs.rmSync(keeperDir, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  const r = await markBasket({
    index: 'qai', basket: { vault: VAULT, assets: { AKE: { address: AKE, decimals: 8 } } }, level: 100, navBase: 100,
    prices: AKE_AT_STEP_2, members: ['AKE'], reconstituted: false, dryRun: false, keeperDir, date: '2026-12-21', clients,
  });
  assert.deepEqual(r.refused, []);
  assert.deepEqual(prices, [START, STEP_1, STEP_2]);
  // The check of the second step: a block number, the call and its estimate — nothing in between.
  assert.deepEqual(requests.slice(requests.indexOf('eth_getTransactionReceipt') + 1).slice(0, 3), ['eth_blockNumber', 'eth_call', 'eth_estimateGas']);
});
