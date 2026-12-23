/**
 * viem's HTTP transport, for a node that turns requests away.
 *
 * GIWA's public endpoint (https://sepolia-rpc.giwa.io) counts requests in
 * windows of 10 seconds. Past the count it answers the JSON-RPC error -32016
 * "over rate limit" until the next window opens, so the same request is
 * answered a few seconds later. viem asks again only after some codes (-32603,
 * -32005, -1, 429), within about a second, and after an HTTP error without a
 * JSON body: -32016 is asked once and thrown, also when the HTTP status is
 * 429. keeper/basket-recon.mjs then stopped on an answer that says nothing
 * about its call — before a fill it cancelled a good auction first.
 *
 *   A READ (READS below) that the node turns away for a reason of its own
 *   (nodeRefusal) is asked again every READ_TIMING.stepMs, for at most
 *   READ_TIMING.waitMs (keeper/readback.mjs: 1 s, 30 s). When that time is
 *   over its error is thrown as it was, with a mark (turnedAway). The node's
 *   verdict on a call — a revert, out of gas, a method it does not have, a
 *   block it has not got — is thrown at once, as before.
 *
 *   A SIGNED TRANSACTION (eth_sendRawTransaction) is offered again only when
 *   a limiter turned it away (limited): the gateway in front of the node
 *   (proxyd) checks its limiters before it passes a request on, so the
 *   transaction was not sent. What is offered again is the same signed bytes
 *   — one nonce, one hash — so the chain can take them only once. After any
 *   other failure (a timeout, an HTTP 5xx, an internal error) the node may
 *   have it: it is not offered again, and the error is thrown as before.
 *   When the answer is that these bytes or their nonce are in already, it can
 *   be this very transaction (a gateway can pass one request to more than one
 *   backend). "Already known" is answered with its hash; an error the caller
 *   signs the call again after (NONCE_RACE, keeper/nonce-race.mjs) is thrown
 *   only when the node does not know that hash. The hash can also be the one of
 *   an earlier, equal call that was signed under the same nonce: the caller
 *   checks that (call() in basket-recon.mjs).
 *
 *   EVERY OTHER METHOD (eth_sendTransaction, which the node signs anew each
 *   time it is asked; anvil's evm_ methods) is asked once.
 *
 * With a node that answers, the requests are the ones viem's own transport
 * makes, and that one look-up after an error for the nonce.
 */
import { http, keccak256 } from 'viem';
import { sleep } from './basket-plan.mjs';
import { NONCE_RACE } from './nonce-race.mjs';
import { READ_TIMING } from './readback.mjs';

/** The methods without a side effect that basket-recon.mjs uses, viem's own included. */
const READS = new Set([
  'eth_blockNumber', 'eth_call', 'eth_chainId', 'eth_estimateGas', 'eth_fillTransaction', 'eth_gasPrice', 'eth_getBlockByNumber', 'eth_getCode',
  'eth_getLogs', 'eth_getTransactionByHash', 'eth_getTransactionCount', 'eth_getTransactionReceipt', 'eth_maxPriorityFeePerGas', 'web3_clientVersion',
]);

/** Codes that say the request was not judged. The gateway's: a rate limit
 *  -32016, -32017, too many requests at once -32024, its backends offline,
 *  unhealthy or over capacity -32010, -32011, -32012, -32018, a backend's
 *  broken answer -32013, a timeout -32015, a cancelled request -32023. Other
 *  nodes': 429, "limit exceeded" -32005, a server that is busy -32009. */
const NOT_JUDGED = new Set([429, -32005, -32009, -32010, -32011, -32012, -32013, -32015, -32016, -32017, -32018, -32023, -32024]);
const LIMITER = /rate.?limit|too many requests/i;
/** Words of a verdict on the call, whatever code they come with. */
const VERDICT = /revert|out of gas|evm error|vm execution/i;

function causes(e) {
  const out = [];
  for (let c = e; c && out.length < 10; c = c.cause) out.push(c);
  return out;
}

/** What came back for the request, out of viem's chain of causes:
 *  { code, data, text } for a JSON-RPC error, { status, text } for an HTTP
 *  error without one (status null: no answer at all); null for anything else. */
function answerOf(e) {
  const chain = causes(e);
  const rpc = chain.find((c) => c.name === 'RpcRequestError');
  if (rpc) return { code: rpc.code, data: rpc.data, text: String(rpc.details ?? '').split('\n')[0] };
  const web = chain.find((c) => c.name === 'HttpRequestError' || c.name === 'TimeoutError');
  return web ? { status: web.status ?? null, text: String(web.details ?? web.shortMessage ?? '').split('\n')[0] } : null;
}

/** Why the node turned a request away without judging it, in a few words;
 *  null when the error is its verdict on the request, or not the node's. */
export function nodeRefusal(e) {
  const a = answerOf(e);
  if (!a) return null;
  if ('status' in a) {
    if (a.status == null) return `no answer: ${a.text}`;
    return a.status === 408 || a.status === 429 || a.status >= 500 ? `HTTP ${a.status}` : null;
  }
  if (VERDICT.test(a.text)) return null;
  const own = LIMITER.test(a.text) || NOT_JUDGED.has(a.code)
    || (a.code === -32603 && a.data == null) // an internal error; with data it can be a revert
    || (a.code === -32000 && /^internal error$/i.test(a.text)); // the gateway's; -32000 is also many verdicts
  return own ? a.text || `code ${a.code}` : null;
}

/** Whether a limiter turned the request away before it was passed on: one of
 *  the gateway's two (-32016; -32017 for one sending account), or an HTTP 429
 *  without a JSON-RPC error, from in front of the gateway. The gateway's other
 *  answers can come after a backend has seen the request. */
export function limited(e) {
  const a = answerOf(e);
  if (!a) return false;
  return 'status' in a ? a.status === 429 : a.code === -32016 || a.code === -32017;
}

/** The mark on an error (or on one of its causes) whose request was turned
 *  away until the time to ask again was over: { method, times, ms, why }.
 *  With times 0 it is a transaction that was held back (tooLate). */
export function turnedAway(e) {
  return causes(e).find((c) => c.turnedAway)?.turnedAway ?? null;
}
/** That mark in words. */
export const awayText = (a) => (a.times ? `the node turned ${a.method} away ${a.times} time(s) over ${(a.ms / 1000).toFixed(0)} s (${a.why})` : 'the run had to wait for the node');

/** What the transports of one run share.
 *    sendBy   { at, waits } of the call in hand, or null. No wait goes on past
 *             the moment `at` (Date.now()'s clock), and a transaction that is
 *             tooLate is not passed to the node
 *    waits    how many waits the run has made for the node
 *    offered  how many transactions of the run the node may have: not one that
 *             a limiter turned away, that was held back, or that was refused
 *             for its nonce while the node does not know its hash */
export const newPatience = () => ({ sendBy: null, waits: 0, offered: 0 });

/** Whether the run waited for the node since `sendBy.waits` was read and is
 *  now past the moment `sendBy.at`. A run that did not wait is not held to it. */
export const tooLate = (state, sendBy = state.sendBy) => sendBy != null && state.waits > sendBy.waits && Date.now() > sendBy.at;

/** viem's http(url) with the rules above. `log` gets one line for a request
 *  that was asked more than once. */
export function patientHttp(url, { state = newPatience(), log = () => {} } = {}) {
  const plain = http(url);
  return (params) => {
    const transport = plain(params);
    const ask = transport.request;

    /** Calls fn until it answers; `whyAgain(error)` is the reason to ask again, or null. */
    async function patiently(method, fn, whyAgain) {
      const t0 = Date.now();
      let why = null;
      for (let time = 1; ; time++) {
        try {
          const out = await fn();
          if (time > 1) log(`  (the node turned ${method} away ${time - 1} time(s) — ${why}; answered after ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
          return out;
        } catch (e) {
          const reason = turnedAway(e) ? null : whyAgain(e); // marked: a look-up inside fn, at its own end
          if (reason == null) throw e;
          why = reason;
          const now = Date.now();
          const left = Math.min(t0 + READ_TIMING.waitMs, state.sendBy?.at ?? Infinity) - now;
          if (!(left > 0)) {
            e.turnedAway = { method, times: time, ms: now - t0, why };
            log(`  (the node turned ${method} away ${time} time(s) over ${((now - t0) / 1000).toFixed(1)} s — ${why}; not asked again)`);
            throw e;
          }
          state.waits++;
          await sleep(Math.min(READ_TIMING.stepMs, left));
        }
      }
    }

    const read = (args, options) => patiently(args.method, () => ask(args, options), nodeRefusal);

    async function offer(args, options) {
      const hash = keccak256(args.params[0]);
      return patiently(args.method, async () => {
        try {
          const out = await ask(args, options);
          state.offered++;
          return out;
        } catch (e) {
          if (limited(e)) throw e;
          state.offered++;
          // These bytes, or their nonce, are in already. When the node knows
          // this hash, these bytes were sent: signed again, the call would go
          // out twice.
          const { text = '' } = answerOf(e) ?? {};
          if (/already known|already imported/i.test(text)) return hash;
          if (NONCE_RACE.test(text)) {
            if (await read({ method: 'eth_getTransactionByHash', params: [hash] })) return hash;
            state.offered--;
          }
          throw e;
        }
      }, (e) => (limited(e) ? nodeRefusal(e) : null));
    }

    return {
      ...transport,
      async request(args, options) {
        if (READS.has(args.method)) return read(args, options);
        if (/_send/.test(args.method) && tooLate(state)) throw Object.assign(new Error('held back: too late'), { turnedAway: { method: args.method, times: 0, ms: 0, why: null } });
        if (args.method === 'eth_sendRawTransaction') return offer(args, options);
        if (/_send/.test(args.method)) state.offered++;
        return ask(args, options);
      },
    };
  };
}
