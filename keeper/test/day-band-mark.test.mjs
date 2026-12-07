/**
 * The day-band helpers of keeper/basket-mark.mjs and the loss-anchor test of
 * keeper/basket-recon.mjs (2026-11-29, for the 2026-12 redeploy). Pure — no
 * chain. The chain rehearsal is keeper/rehearse-day-band.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { toFunctionSelector } from 'viem';
import { clampToDayBand, dayBandWindow, todaysAnchor, stepRounds, dayBandShape, stepsTo, STEP_BPS } from '../basket-mark.mjs';
import { lossAnchorOk } from '../basket-recon.mjs';

const push4 = (sig) => `63${toFunctionSelector(sig).slice(2)}`;

test('day band window floors the drift exactly as the contract does', () => {
  assert.deepEqual(dayBandWindow(8_644_200_000n, 1000), { lo: 7_779_780_000n, hi: 9_508_620_000n });
  assert.deepEqual(dayBandWindow(999n, 1000), { lo: 900n, hi: 1098n }); // drift 99.9 → 99
});

test('Barbell BTC +11% against a 10% band stops at the edge; inside the band goes to the target', () => {
  const anchor = 8_644_200_000n;
  assert.equal(clampToDayBand(9_595_062_000n, anchor, 1000), 9_508_620_000n);
  assert.equal(clampToDayBand(9_000_000_000n, anchor, 1000), 9_000_000_000n);
  assert.equal(clampToDayBand(7_000_000_000n, anchor, 1000), 7_779_780_000n);
  // the next UTC day the anchor is the edge, and the target is inside
  assert.equal(clampToDayBand(9_595_062_000n, 9_508_620_000n, 1000), 9_595_062_000n);
});

test('a 25% band with a +30% move: 14.9% steps up to the edge, two rounds', () => {
  const cur = 6_310_000_000n;
  const goal = clampToDayBand(8_203_000_000n, cur, 2500);
  assert.equal(goal, 7_887_500_000n);
  const steps = stepsTo(cur, goal);
  assert.equal(steps.length, 2);
  assert.ok(steps[0] <= (cur * (10_000n + STEP_BPS)) / 10_000n);
  const rounds = stepRounds([{ address: 'A', steps }, { address: 'B', steps: [5n] }, { address: 'C', steps: [7n] }]);
  assert.equal(rounds.length, 2);
  assert.deepEqual(rounds[0].map((p) => p.address), ['A', 'B', 'C']);
  assert.deepEqual(rounds[1].map((p) => [p.address, p.price]), [['A', goal]]);
});

test("today's anchor: refAnchor when it is today's, else the current reference", () => {
  assert.equal(todaysAnchor([100n, 20_786n, 1n], 120n, 20_786n), 100n);
  assert.equal(todaysAnchor([100n, 20_785n, 1n], 120n, 20_786n), 120n);
  assert.equal(todaysAnchor({ price: 0n, day: 0n, from: 0n }, 120n, 0n), 120n); // never anchored
});

test('dayBandShape: both selectors → day band; neither → deployed; one → refused', () => {
  const both = `0x60${push4('refDayBandBps()')}00${push4('setRefPrices(address[],uint256[])')}`;
  assert.equal(dayBandShape(both), true);
  assert.equal(dayBandShape(`0x60${push4('setRefPrice(address,uint256)')}`), false);
  assert.throws(() => dayBandShape(`0x${push4('refDayBandBps()')}`), /only one/);
});

test('loss anchor: fills open on the third UTC day from admission (A = day 100)', () => {
  const A = 100n;
  const t = (day) => day * 86_400n + 3_600n;
  // committed at admission: refPriceUpdatedAt 0
  // day A first post: anchor = (committed, A, 0); prev = empty
  let anchor = [10n, A, 0n];
  let prev = [0n, 0n, 0n];
  assert.equal(lossAnchorOk(anchor, prev, A), false);
  // day A+1, before the post: anchor is yesterday's record but from = 0
  assert.equal(lossAnchorOk(anchor, prev, A + 1n), false);
  // day A+1 post: prev = (committed, A, 0); anchor = (dayA price, A+1, t(A))
  prev = anchor; anchor = [11n, A + 1n, t(A)];
  assert.equal(lossAnchorOk(anchor, prev, A + 1n), false);
  // day A+2, before the post: yesterday's record, posted on A → ok
  assert.equal(lossAnchorOk(anchor, prev, A + 2n), true);
  // day A+2 post: prev = (dayA price, A+1, t(A)) → ok
  prev = anchor; anchor = [12n, A + 2n, t(A + 1n)];
  assert.equal(lossAnchorOk(anchor, prev, A + 2n), true);
  // a missed day: last post on A+2, now A+4 → refAnchor two days old → none
  assert.equal(lossAnchorOk(anchor, prev, A + 4n), false);
});

test('a refusal in round 1 marks the original plan, so round 2 skips it', () => {
  const plans = [{ address: 'X', steps: [1n, 2n] }, { address: 'Y', steps: [3n] }];
  const rounds = stepRounds(plans);
  rounds[0][0].plan.dropped = true;
  assert.deepEqual(rounds[1].filter((p) => !p.plan.dropped), []);
});
