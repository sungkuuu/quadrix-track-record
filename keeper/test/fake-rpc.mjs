/**
 * Test helper: a FakeChain (fake-chain.mjs) behind a JSON-RPC server on
 * 127.0.0.1. A test then runs the keeper with viem's real HTTP client, its
 * encoding, its own retries and its errors, and with a private-key signer.
 *
 * The server can turn requests away. `turnAway({ method, params, to, fn })`
 * is asked before each request (`fn`: the vault or token function that an
 * eth_call, an estimate or a raw transaction carries; `to`: its target); null
 * answers the request, anything else is the answer instead:
 *   { http, error }   an HTTP status with a JSON-RPC error body
 *                     (OVER_RATE_LIMIT is the public endpoint's own answer)
 *   { http, body }    an HTTP status without one
 *   { hangUp: true }  the connection is closed without an answer
 *   { delayMs }       the request is answered, that much later
 * with `after: true` the request is carried out first and only its answer is
 * lost.
 *
 * As on a public chain, the chain's clock runs with the wall clock: a second
 * without a transaction adds a block one second later. Unlike there, a
 * transaction is mined at once, in a block of its own, one second after the
 * last: each one puts the chain up to a second further ahead.
 */
import http from 'node:http';
import { decodeFunctionData, encodeErrorResult, encodeFunctionResult, getAddress, keccak256, multicall3Abi, parseTransaction, recoverTransactionAddress, toHex } from 'viem';
import { VAULT_ABI, ERC20_ABI, MULTICALL3 } from '../basket-plan.mjs';

export const OVER_RATE_LIMIT = { http: 429, error: { code: -32016, message: 'over rate limit' } };

const hex = (n) => `0x${BigInt(n).toString(16)}`;
const Z32 = `0x${'0'.repeat(64)}`;
const BLOOM = `0x${'0'.repeat(512)}`;
const lc = (a) => String(a).toLowerCase();
const rpcError = (code, message, data) => Object.assign(new Error(message), { rpc: { code, message, ...(data !== undefined ? { data } : {}) } });

export async function startNode(chain, { turnAway = () => null, clientVersion = 'fake/1.0' } = {}) {
  /** Every request: { method, params, to, fn, away }. */
  const requests = [];
  /** Every raw transaction offered: { raw, fn, nonce, taken }. */
  const offers = [];
  let lastBlockAt = Date.now();

  const abiOf = (to) => (lc(to) === lc(chain.vault) ? VAULT_ABI : ERC20_ABI);
  const decode = (to, data) => { const { functionName, args = [] } = decodeFunctionData({ abi: abiOf(to), data }); return { address: getAddress(to), functionName, args: [...args] }; };
  const isView = (c) => abiOf(c.address).some((x) => x.type === 'function' && x.name === c.functionName && x.stateMutability === 'view');
  const encode = (c, result) => encodeFunctionResult({ abi: abiOf(c.address), functionName: c.functionName, result });
  const reverted = (e) => {
    const reason = e.cause?.reason;
    if (reason == null) throw e;
    let data = '0x';
    try { data = encodeErrorResult({ abi: VAULT_ABI, errorName: reason }); } catch { /* not an error of the vault's ABI */ }
    return rpcError(3, 'execution reverted', data);
  };

  function blockAt(tag) {
    if (tag == null || ['latest', 'pending', 'safe', 'finalized'].includes(tag)) return chain.head;
    const b = chain.block(BigInt(tag));
    if (!b) throw rpcError(-32001, `block not found: ${tag}`);
    return b;
  }
  /** A call's return data at block `b`; throws a revert as the node words it. */
  function run(from, c, b) {
    try {
      if (isView(c)) return encode(c, chain.read(c, b.state, b));
      const state = structuredClone(b.state);
      chain.apply(state, { number: b.number + 1n, timestamp: b.timestamp + 1n }, from, c);
      if (c.functionName === 'openAuction') return encode(c, BigInt(state.auctions.length - 1));
      if (c.functionName === 'fill') return encode(c, 1n);
      if (c.functionName === 'approve') return encode(c, true);
      return '0x';
    } catch (e) { throw reverted(e); }
  }
  const block = (b) => ({
    number: hex(b.number), hash: keccak256(toHex(`b${b.number}`)), parentHash: keccak256(toHex(`b${b.number - 1n}`)), timestamp: hex(b.timestamp), baseFeePerGas: '0x320',
    gasLimit: hex(60_000_000), gasUsed: '0x0', miner: `0x${'0'.repeat(40)}`, transactions: [], logsBloom: BLOOM, difficulty: '0x0', extraData: '0x', nonce: '0x0000000000000000',
    sha3Uncles: Z32, size: '0x0', stateRoot: Z32, receiptsRoot: Z32, transactionsRoot: Z32, uncles: [], mixHash: Z32, totalDifficulty: '0x0',
  });
  const logOut = (l) => ({ address: l.address, topics: l.topics, data: l.data, blockNumber: hex(l.blockNumber), transactionHash: l.transactionHash, logIndex: hex(l.logIndex), blockHash: l.blockHash, transactionIndex: '0x0', removed: false });
  const nonceOf = (a) => chain.sent.filter((x) => lc(x.from) === lc(a)).length;

  async function answer({ method, params = [] }, q) {
    switch (method) {
      case 'web3_clientVersion': return clientVersion;
      case 'eth_chainId': return hex(91342);
      case 'eth_blockNumber': return hex(chain.head.number);
      case 'eth_getBlockByNumber': { const b = ['latest', 'pending'].includes(params[0]) ? chain.head : chain.block(BigInt(params[0])); return b ? block(b) : null; }
      case 'eth_getCode': return lc(params[0]) === lc(chain.vault) ? chain.code() : '0x6080';
      case 'eth_getTransactionCount': return hex(nonceOf(params[0]));
      case 'eth_maxPriorityFeePerGas': return hex(1_000_000);
      case 'eth_gasPrice': return hex(1_000_320);
      case 'eth_call': {
        const [{ from, to, data }, tag] = params;
        const b = blockAt(tag);
        if (lc(to) !== lc(MULTICALL3)) return run(from, q.call, b);
        const { args: [calls] } = decodeFunctionData({ abi: multicall3Abi, data });
        return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: calls.map((c) => ({ success: true, returnData: run(from, decode(c.target, c.callData), b) })) });
      }
      case 'eth_estimateGas': run(params[0].from, q.call, blockAt(params[1])); return hex(100_000);
      case 'eth_sendRawTransaction': {
        const raw = params[0];
        const hash = keccak256(raw);
        const from = await recoverTransactionAddress({ serializedTransaction: raw });
        const next = nonceOf(from);
        if (q.nonce !== next) throw rpcError(-32000, q.nonce < next ? `nonce too low: next nonce ${next}, tx nonce ${q.nonce}` : 'nonce too high');
        chain.send(from, { ...q.call, gas: parseTransaction(raw).gas }, { hash });
        lastBlockAt = Date.now();
        offers.at(-1).taken = true;
        return hash;
      }
      case 'eth_getTransactionReceipt': {
        const r = chain.receipts.get(lc(params[0]));
        if (!r) return null;
        return { transactionHash: r.transactionHash, blockNumber: hex(r.blockNumber), blockHash: keccak256(toHex(`b${r.blockNumber}`)), transactionIndex: '0x0', status: r.status === 'success' ? '0x1' : '0x0', gasUsed: hex(r.gasUsed), cumulativeGasUsed: hex(r.gasUsed), effectiveGasPrice: '0x1', logs: r.logs.map(logOut), logsBloom: BLOOM, type: '0x2', contractAddress: null, from: r.from, to: r.to };
      }
      case 'eth_getTransactionByHash': {
        const t = chain.txs.get(lc(params[0]));
        return t ? { hash: t.hash, from: t.from, to: t.to, blockNumber: hex(t.blockNumber), blockHash: keccak256(toHex(`b${t.blockNumber}`)), transactionIndex: '0x0', nonce: '0x0', gas: '0x0', gasPrice: '0x1', value: '0x0', input: '0x', type: '0x2', chainId: hex(91342), v: '0x0', r: Z32, s: Z32 } : null;
      }
      case 'eth_getLogs': {
        const [{ address, fromBlock, toBlock, topics = [] }] = params;
        const wanted = (l) => topics.every((t, i) => t == null || [t].flat().some((x) => lc(x) === lc(l.topics[i])));
        return chain.logs.filter((l) => lc(l.address) === lc(address) && l.blockNumber >= BigInt(fromBlock) && l.blockNumber <= BigInt(toBlock) && wanted(l)).map(logOut);
      }
      case 'evm_increaseTime': chain.timeOffset += BigInt(params[0]); return '0x0';
      case 'evm_mine': chain.mine(); lastBlockAt = Date.now(); return '0x0';
      default: throw rpcError(-32601, `the method ${method} does not exist/is not available`);
    }
  }

  function readRequest(j) {
    const q = { method: j.method, params: j.params ?? [], to: null, fn: null, away: false };
    if ((j.method === 'eth_call' || j.method === 'eth_estimateGas') && lc(q.params[0].to) !== lc(MULTICALL3)) q.call = decode(q.params[0].to, q.params[0].data);
    if (j.method === 'eth_sendRawTransaction') {
      const tx = parseTransaction(q.params[0]);
      q.call = decode(tx.to, tx.data);
      q.nonce = tx.nonce ?? 0;
      offers.push({ raw: q.params[0], fn: q.call.functionName, nonce: q.nonce, taken: false });
    }
    if (q.call) { q.to = q.call.address; q.fn = q.call.functionName; }
    requests.push(q);
    return q;
  }

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const j = JSON.parse(body);
      const say = (status, text, type = 'application/json') => { res.writeHead(status, { 'content-type': type }); res.end(text); };
      const carryOut = async (q) => {
        try { return { jsonrpc: '2.0', id: j.id, result: await answer(j, q) }; } catch (e) {
          if (!e.rpc) throw e;
          return { jsonrpc: '2.0', id: j.id, error: e.rpc };
        }
      };
      try {
        const seconds = Math.floor((Date.now() - lastBlockAt) / 1000);
        if (seconds >= 1) { chain.mine(() => {}, { dt: BigInt(seconds) }); lastBlockAt += seconds * 1000; }
        const q = readRequest(j);
        const away = turnAway(q);
        if (away?.delayMs) await new Promise((r) => setTimeout(r, away.delayMs));
        if (!away || away.delayMs) return say(200, JSON.stringify(await carryOut(q)));
        q.away = true;
        if (away.after) await carryOut(q);
        if (away.hangUp) return req.socket.destroy();
        return away.error ? say(away.http, JSON.stringify({ jsonrpc: '2.0', id: j.id, error: away.error })) : say(away.http, away.body ?? '', 'text/html');
      } catch (e) {
        return say(200, JSON.stringify({ jsonrpc: '2.0', id: j.id, error: { code: -32099, message: `fake-rpc: ${e.message}` } }));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`, chain, requests, offers,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}
