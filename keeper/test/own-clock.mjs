/**
 * A clock of the test, for the tool and the fake node alike (both read
 * Date.now()), so that a slow machine does not use up the time they measure.
 * It moves when the test moves it (pass) and by each wait of the tool (a timer
 * that a file of keeper/ sets, such as sleep() in basket-plan.mjs), which takes
 * no real time then; `waits` lists those waits, in ms. A tool that goes on
 * waiting is stopped at the 1,001st, and the test fails. In a wait of any other
 * kind the clock stands still. `mock` is the test's own: the clock ends with
 * the test. Make one in a test, not two.
 */
import { afterEach } from 'node:test';
import { sleep } from '../basket-plan.mjs';

let stopped = null; // the error that stopped the tool
afterEach(() => { const e = stopped; stopped = null; if (e) throw e; }); // the tool may have taken it for an answer of the node

export function ownClock(mock) {
  let now = Date.now();
  const waits = [];
  const { setTimeout } = globalThis;
  mock.method(Date, 'now', () => now);
  mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const caller = new Error().stack.split('\n').slice(1).find((line) => !/own-clock\.mjs|test_runner/.test(line));
    if (!/\/keeper\/[^/]+\.mjs:/.test(caller)) return setTimeout(fn, ms, ...args); // a timer of viem, of fetch or of the test
    waits.push(ms);
    if (!(ms >= 0) || waits.length > 1_000) throw stopped = new Error(`wait ${waits.length} of this test, ${ms} ms: the tool does not come to an end`);
    now += ms;
    return setTimeout(fn, 0, ...args);
  });
  sleep(0);
  if (waits.pop() !== 0) throw new Error('ownClock does not see the waits of the tool'); // it would stand still in them
  return { waits, pass: (ms) => { now += ms; } };
}
