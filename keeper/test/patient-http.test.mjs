/**
 * keeper/patient-http.mjs — what a request does when the node turns it away.
 * Against a local HTTP server (127.0.0.1): no network, no real key.
 *
 *   node --test keeper/test/patient-http.test.mjs
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPublicClient, createWalletClient, getAddress, http as viemHttp, keccak256, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { patientHttp, newPatience, turnedAway, awayText, limited, nodeRefusal } from '../patient-http.mjs';
import { isNonceRace } from '../nonce-race.mjs';
import { READ_TIMING, READ_WAIT_MS, READ_STEP_MS } from '../readback.mjs';
import { VAULT_ABI, chainFor, toRefPrice } from '../basket-plan.mjs';
import { FakeChain } from './fake-chain.mjs';
import { startNode, OVER_RATE_LIMIT } from './fake-rpc.mjs';
import { ownClock } from './own-clock.mjs';

beforeEach(() => { READ_TIMING.stepMs = 2; READ_TIMING.waitMs = READ_WAIT_MS; }); // the tool's own bound; where it has to run out, a test shortens it or takes the clock (refusing)

/** A server whose paths are nodes: `on(script)` gives the URL of one that
 *  answers its n-th request (from 1) with script(request, n) — { result },
 *  { http, error }, { http, body } or { hangUp } — and lists its requests. */
const nodes = new Map();
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const node = nodes.get(req.url);
    const j = JSON.parse(body);
    node.asked.push(j);
    const a = node.script(j, node.asked.length);
    if (a.hangUp) return req.socket.destroy();
    const json = a.body === undefined;
    res.writeHead(a.http ?? 200, { 'content-type': json ? 'application/json' : 'text/html' });
    return res.end(json ? JSON.stringify({ jsonrpc: '2.0', id: j.id, ...(a.error ? { error: a.error } : { result: a.result }) }) : a.body);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
after(() => { server.closeAllConnections(); server.close(); });
function on(script) {
  const url = `http://127.0.0.1:${server.address().port}/${nodes.size}`;
  const node = { script, asked: [], url };
  nodes.set(new URL(url).pathname, node);
  return node;
}
/** The transport with a minute for each request instead of viem's 10 s: many run at the same time here, and one that a slow
 *  machine did not finish in time would be asked twice. */
const unhurried = (transport) => (params) => transport({ ...params, timeout: 60_000 });
function client(node, extra = {}) {
  const state = newPatience();
  const lines = [];
  const transport = unhurried(patientHttp(node.url, { state, log: (m) => lines.push(m) }));
  return { state, lines, transport, pc: createPublicClient({ chain: chainFor(node.url), transport }), ...extra };
}
/** A node that turns every request away, each after `ms` on a clock of the test, and the tool with its own step and bound: they
 *  run out after a number of answers, however slow the machine is. */
function refusing(mock, ms) {
  READ_TIMING.stepMs = READ_STEP_MS;
  const clock = ownClock(mock);
  return { clock, node: on(() => { clock.pass(ms); return OVER_RATE_LIMIT; }) };
}
const failure = async (p) => { try { await p; } catch (e) { return e; } throw new Error('it did not fail'); };
const err = (code, message, status = 200, data) => ({ http: status, error: { code, message, ...(data !== undefined ? { data } : {}) } });

// The answers of the gateway (proxyd) are written with its own codes, texts
// and HTTP status; the others are answers seen from this or another node.
const NOT_JUDGED = {
  'the rate limit': OVER_RATE_LIMIT,
  'the rate limit with HTTP 200': err(-32016, 'over rate limit'),
  'the limit per sending account': err(-32017, 'sender is over rate limit', 429),
  'too many requests': err(-32024, 'too many requests', 429),
  'a backend offline': err(-32010, 'backend offline', 503),
  'no healthy backend': err(-32011, 'no backend is currently healthy to serve traffic', 503),
  'a backend over capacity': err(-32012, 'backend is over capacity', 429),
  'a broken answer from a backend': err(-32013, 'backend returned an invalid response', 500),
  'a gateway timeout': err(-32015, 'gateway timeout', 504),
  'an unhealthy backend': err(-32018, 'backend is currently not healthy to serve traffic', 503),
  'a cancelled request': err(-32023, 'context canceled', 499),
  'the gateway\'s internal error': err(-32000, 'internal error', 500),
  'a busy server': err(-32009, 'server is busy, try again later'),
  'a rate limit under another code': err(-32000, 'daily request count exceeded, request rate limited'),
  'an internal error without data': err(-32603, 'Internal error'),
  'the limit of requests': err(-32005, 'limit exceeded'),
  'HTTP 429 without JSON': { http: 429, body: 'slow down' },
  'HTTP 502 without JSON': { http: 502, body: '<html>bad gateway</html>' },
  'HTTP 200 with a page instead of JSON': { http: 200, body: '<html>one moment</html>' },
  'a connection closed without an answer': { hangUp: true },
};
const VERDICTS = {
  'a revert with data': err(3, 'execution reverted', 200, '0x8a164f63'),
  'a revert without data': err(3, 'execution reverted'),
  'a revert under the internal code': err(-32603, 'execution reverted'),
  'an internal error with data': err(-32603, 'Internal error', 200, '0x8a164f63'),
  'out of gas': err(-32003, 'out of gas: gas required exceeds: 500000'),
  'out of gas under another code': err(-32000, 'out of gas'),
  'an EVM error': err(-32603, 'EVM error OutOfFunds'),
  'a gas limit under the need': err(-32000, 'gas required exceeds allowance (500000)'),
  'a method that does not exist': err(-32601, 'the method eth_call does not exist/is not available'),
  'a method not on the allow list': err(-32601, 'rpc method is not whitelisted', 403),
  'bad parameters': err(-32602, 'invalid argument 0', 400),
  'a block the node has not got': err(-32001, 'block not found: 0x10'),
  'a header the node has not got': err(-32000, 'header not found'),
  'a rejected transaction': err(-32100, 'transaction rejected', 400),
  'HTTP 403 without JSON': { http: 403, body: 'forbidden' },
};

test('a read is asked again after every answer that did not judge it, and at once thrown after every one that did', async () => {
  const read = { method: 'eth_call', params: [{ to: `0x${'11'.repeat(20)}`, data: '0x' }, 'latest'] };
  await Promise.all([
    ...Object.entries(NOT_JUDGED).map(async ([what, answer]) => {
      // Five refusals: more than the four times viem itself asks after some of them.
      const node = on((_, n) => (n <= 5 ? answer : { result: '0x01' }));
      const { pc, state, lines } = client(node);
      assert.equal(await pc.request(read), '0x01', what);
      assert.equal(node.asked.length, 6, what);
      assert.ok(node.asked.every((q) => q.method === 'eth_call' && JSON.stringify(q.params) === JSON.stringify(read.params)), `${what}: the same request each time`);
      assert.ok(state.waits >= 1, what);
      assert.equal(lines.length, 1, what);
      assert.match(lines[0], /^ {2}\(the node turned eth_call away \d+ time\(s\) — .+; answered after \d+\.\d s\)$/, what);
    }),
    ...Object.entries(VERDICTS).map(async ([what, answer]) => {
      const node = on(() => answer);
      const { pc, state, lines } = client(node);
      const e = await failure(pc.request(read));
      assert.equal(state.waits, 0, what);
      assert.equal(turnedAway(e), null, what);
      assert.equal(nodeRefusal(e), null, what);
      assert.equal(limited(e), false, what);
      assert.deepEqual(lines, [], what);
      const viem = on(() => answer); // as often as viem's own transport asks
      await failure(createPublicClient({ chain: chainFor(viem.url), transport: unhurried(viemHttp(viem.url)) }).request(read));
      assert.equal(node.asked.length, viem.asked.length, what);
    }),
  ]);
});

test('viem\'s own transport asks once after -32016, whatever the HTTP status: the defect this module is for', async () => {
  for (const status of [200, 429]) {
    const node = on((_, n) => (n === 1 ? err(-32016, 'over rate limit', status) : { result: '0x01' }));
    const e = await failure(createPublicClient({ chain: chainFor(node.url), transport: viemHttp(node.url) }).request({ method: 'eth_blockNumber' }));
    assert.match(e.details, /over rate limit/);
    assert.equal(node.asked.length, 1);
  }
});

test('a node that goes on turning a read away: the node\'s own error at the end of the bound, marked and logged', async ({ mock }) => {
  const { clock, node } = refusing(mock, 100);
  const { pc, state, lines } = client(node);
  const e = await failure(pc.readContract({ address: `0x${'11'.repeat(20)}`, abi: VAULT_ABI, functionName: 'assetCount' }));
  assert.equal(node.asked.length, 29);
  assert.deepEqual(clock.waits, [...Array(27).fill(1_000), 200]); // the 28th answer came after 29.8 s of the 30
  assert.equal(e.walk((x) => x.code != null).code, -32016);
  const mark = turnedAway(e); // found through viem's wrapping
  assert.equal(mark.method, 'eth_call');
  assert.equal(mark.why, 'over rate limit');
  assert.equal(mark.times, 29);
  assert.equal(mark.ms, 30_100);
  assert.equal(state.waits, 28);
  assert.equal(lines.length, 1);
  assert.equal(lines[0], '  (the node turned eth_call away 29 time(s) over 30.1 s — over rate limit; not asked again)');
});

test('the moment a call has to be sent by ends the wait before the bound; past it there is one request; the next call has the bound again', async ({ mock }) => {
  const { clock, node } = refusing(mock, 1);
  const { pc, state } = client(node);
  /** One call: how often the node was asked, and the waits in between. */
  const asked = async () => {
    const before = [node.asked.length, clock.waits.length];
    const e = await failure(pc.request({ method: 'eth_blockNumber' }));
    const times = node.asked.length - before[0];
    assert.equal(turnedAway(e).times, times);
    return [times, clock.waits.slice(before[1])];
  };
  state.sendBy = { at: Date.now() + 1_500, waits: 0 };
  assert.deepEqual(await asked(), [3, [1_000, 498]]); // answers after 1, 1,002 and 1,501 ms
  assert.equal(state.waits, 2);
  state.sendBy = { at: Date.now() - 1, waits: 0 };
  assert.deepEqual(await asked(), [1, []]);
  assert.equal(state.waits, 2);
  state.sendBy = null;
  assert.deepEqual(await asked(), [31, [...Array(29).fill(1_000), 970]]);
});

test('two requests at the same time wait for themselves only', async () => {
  const node = on((q) => (q.method === 'eth_blockNumber' && node.asked.filter((x) => x.method === 'eth_blockNumber').length <= 3 ? OVER_RATE_LIMIT : { result: '0x7' }));
  const { pc, lines } = client(node);
  assert.deepEqual(await Promise.all([pc.request({ method: 'eth_blockNumber' }), pc.request({ method: 'eth_gasPrice' })]), ['0x7', '0x7']);
  assert.equal(node.asked.filter((q) => q.method === 'eth_gasPrice').length, 1);
  assert.equal(lines.length, 1);
});

// ------------------------------------------------------------------- sends
const RAW = `0x02${'ab'.repeat(40)}`;
const HASH = keccak256(RAW);
const hexChain = toHex(91342);
const sendRaw = (c) => c.pc.sendRawTransaction({ serializedTransaction: RAW });
const sends = (node) => node.asked.filter((q) => q.method === 'eth_sendRawTransaction');

test('a signed transaction that a limiter turned away is offered again: the same bytes, until the node takes them once', async () => {
  for (const [what, answer] of Object.entries({
    'the rate limit': OVER_RATE_LIMIT, 'the limit per sending account': NOT_JUDGED['the limit per sending account'], 'HTTP 429 without JSON': NOT_JUDGED['HTTP 429 without JSON'],
  })) {
    const node = on((_, n) => (n <= 3 ? answer : { result: HASH }));
    const c = client(node);
    assert.equal(await sendRaw(c), HASH, what);
    assert.equal(node.asked.length, 4, what);
    assert.ok(node.asked.every((q) => q.method === 'eth_sendRawTransaction' && q.params.length === 1 && q.params[0] === RAW), what);
    assert.equal(c.state.offered, 1, what);
    assert.equal(c.lines.length, 1, what);
  }
});

test('a signed transaction that any other failure met is offered once: the node may have it', async () => {
  const ambiguous = Object.entries(NOT_JUDGED).filter(([, a]) => !([-32016, -32017].includes(a.error?.code) || (a.http === 429 && !a.error)));
  assert.equal(ambiguous.length, Object.keys(NOT_JUDGED).length - 4);
  for (const [what, answer] of [...ambiguous, ['no funds', err(-32000, 'insufficient funds for gas * price + value')], ['a revert', VERDICTS['a revert with data']]]) {
    const node = on((_, n) => (n === 1 ? answer : { result: HASH }));
    const c = client(node);
    const e = await failure(sendRaw(c));
    assert.equal(node.asked.length, 1, what);
    assert.equal(turnedAway(e), null, what);
    assert.equal(c.state.offered, 1, what);
    assert.equal(c.state.waits, 0, what);
    assert.deepEqual(c.lines, [], what);
  }
});

test('turned away, then a failure that leaves it open: not offered a third time', async () => {
  const node = on((_, n) => [OVER_RATE_LIMIT, NOT_JUDGED['HTTP 502 without JSON']][n - 1] ?? { result: HASH });
  const c = client(node);
  const e = await failure(sendRaw(c));
  assert.equal(node.asked.length, 2);
  assert.equal(turnedAway(e), null);
  assert.equal(c.state.offered, 1); // passed on: call() then does not say "not sent"
});

test('the node says it has these bytes, or their nonce, on the first offer or on a later one: the hash when it is this transaction, else the error', async () => {
  const LOOK_UP = 'eth_getTransactionByHash';
  for (const before of [[], [OVER_RATE_LIMIT, OVER_RATE_LIMIT]]) {
    const offers = Array(before.length + 1).fill('eth_sendRawTransaction');
    for (const text of ['already known', 'transaction already imported']) {
      const node = on((_, n) => before[n - 1] ?? err(-32000, text));
      const c = client(node);
      assert.equal(await sendRaw(c), HASH, text);
      assert.deepEqual(node.asked.map((q) => q.method), offers, text);
      assert.equal(c.state.offered, 1, text);
    }
    // These two make the caller sign the call again (nonce-race.mjs): this
    // transaction is mined, or another one took the nonce. The look-up by
    // hash is a read, so it is asked again when it is turned away.
    for (const text of ['nonce too low: next nonce 8, tx nonce 7', 'replacement transaction underpriced']) {
      for (const known of [true, false]) {
        let looks = 0;
        const node = on((q, n) => (q.method === LOOK_UP ? (++looks === 1 ? OVER_RATE_LIMIT : { result: known ? { hash: HASH } : null }) : before[n - 1] ?? err(-32000, text)));
        const c = client(node);
        const out = await sendRaw(c).catch((e) => e);
        assert.deepEqual(node.asked.map((q) => q.method), [...offers, LOOK_UP, LOOK_UP], text);
        assert.deepEqual(node.asked.at(-1).params, [HASH]);
        if (known) assert.equal(out, HASH);
        else assert.ok(isNonceRace(out), `${text}: thrown as it was`);
        assert.equal(c.state.offered, known ? 1 : 0, text); // the node does not have it: a caller may say so
      }
    }
  }
});

test('the look-up of a transaction refused for its nonce turned away to the end: not offered again, and it is not known whether the node has it', async () => {
  READ_TIMING.waitMs = 40;
  const node = on((q) => (q.method === 'eth_getTransactionByHash' ? OVER_RATE_LIMIT : err(-32000, 'nonce too low')));
  const c = client(node);
  const e = await failure(sendRaw(c));
  assert.equal(sends(node).length, 1);
  assert.equal(turnedAway(e).method, 'eth_getTransactionByHash');
  assert.equal(isNonceRace(e), false); // else the caller would sign it again
  assert.equal(c.state.offered, 1);
  assert.equal(c.lines.length, 1);
  assert.match(c.lines[0], /the node turned eth_getTransactionByHash away \d+ time\(s\) .*; not asked again\)$/);
});

test('after a wait, a transaction is not passed to the node past the moment it has to be sent by; without a wait it is', async () => {
  const from = getAddress(`0x${'22'.repeat(20)}`);
  const past = Date.now() - 1;
  const ahead = Date.now() + 60_000;
  for (const [sendBy, waits, passes] of [[{ at: past, waits: 2 }, 3, false], [{ at: past, waits: 3 }, 3, true], [{ at: ahead, waits: 2 }, 3, true], [null, 3, true]]) {
    const node = on((q) => ({ result: q.method === 'eth_chainId' ? hexChain : HASH }));
    const c = client(node);
    const wallet = createWalletClient({ account: from, chain: chainFor(node.url), transport: c.transport });
    for (const send of [() => sendRaw(c), () => wallet.sendTransaction({ to: from, value: 0n })]) {
      Object.assign(c.state, { sendBy, waits, offered: 0 });
      const before = node.asked.length;
      const out = await send().catch((e) => e);
      const sent = node.asked.slice(before).filter((q) => /_send/.test(q.method)).length;
      assert.equal(sent, passes ? 1 : 0);
      assert.equal(c.state.offered, passes ? 1 : 0);
      if (passes) assert.equal(out, HASH);
      else {
        assert.equal(turnedAway(out).times, 0); // found through viem's wrapping
        assert.equal(awayText(turnedAway(out)), 'the run had to wait for the node');
      }
    }
  }
});

test('a signed transaction that is turned away to the end of the bound: marked, and nothing was passed to the node', async ({ mock }) => {
  const { clock, node } = refusing(mock, 100);
  const c = client(node);
  const e = await failure(sendRaw(c));
  assert.equal(turnedAway(e).method, 'eth_sendRawTransaction');
  assert.equal(c.state.offered, 0);
  assert.equal(node.asked.length, 29);
  assert.equal(clock.waits.length, 28);
  assert.equal(new Set(node.asked.map((q) => q.params[0])).size, 1);
});

test('a transaction the node signs (an unlocked account), and a node command, are asked once', async () => {
  const from = getAddress(`0x${'22'.repeat(20)}`);
  const node = on((q) => (q.method === 'eth_chainId' ? { result: hexChain } : OVER_RATE_LIMIT));
  const c = client(node);
  const wallet = createWalletClient({ account: from, chain: chainFor(node.url), transport: c.transport });
  const e = await failure(wallet.sendTransaction({ to: from, value: 0n }));
  assert.equal(node.asked.filter((q) => /_sendTransaction$/.test(q.method)).length, 1);
  assert.equal(c.state.offered, 1); // it may have been sent
  assert.equal(turnedAway(e), null);
  await failure(c.pc.request({ method: 'evm_increaseTime', params: [1] }));
  assert.equal(node.asked.filter((q) => q.method === 'evm_increaseTime').length, 1);
  assert.equal(c.state.waits, 0);
});

test('with a node that answers, the requests are viem\'s own: reads, a simulation, a signed send and its receipt', async () => {
  const account = privateKeyToAccount(`0x${'11'.repeat(32)}`); // a throwaway key
  const V = getAddress(`0x${'33'.repeat(20)}`);
  const AAA = getAddress(`0x${'11'.repeat(20)}`);
  const ref = toRefPrice(10, 8);
  const seen = [];
  for (const make of [(url) => viemHttp(url), (url) => patientHttp(url)]) {
    const chain = new FakeChain({ vault: V, owner: account.address, assets: [{ address: AAA, symbol: 'mAAA', decimals: 8, balance: 1n, ref, registry: true }] });
    const node = await startNode(chain);
    const transport = make(node.url);
    const pc = createPublicClient({ chain: chainFor(node.url), transport });
    const wallet = createWalletClient({ account, chain: chainFor(node.url), transport });
    const call = { address: V, abi: VAULT_ABI, functionName: 'setRefPrice', args: [AAA, ref] };
    assert.equal(await pc.readContract({ address: V, abi: VAULT_ABI, functionName: 'assetCount' }), 1n);
    const { request } = await pc.simulateContract({ ...call, account });
    const hash = await wallet.writeContract({ ...request, gas: 90_000n });
    assert.equal((await pc.waitForTransactionReceipt({ hash })).status, 'success');
    await failure(pc.simulateContract({ ...call, args: [V, ref], account })); // a revert
    seen.push({ requests: node.requests.map(({ method, params }) => ({ method, params })), hash });
    await node.close();
  }
  assert.ok(seen[0].requests.length >= 8);
  assert.deepEqual(seen[1], seen[0]);
  const limit = (transport) => transport({}).config.timeout; // of one request; client() gives it a minute
  assert.equal(limit(patientHttp('http://127.0.0.1')), limit(viemHttp('http://127.0.0.1')));
});
