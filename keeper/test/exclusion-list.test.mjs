/**
 * The qX20 exclusion list, by date: which ticker is out on which day, and that
 * keeper/paper-index.mjs carries the same list as keeper/update-nav.mjs.
 *
 *   node --test keeper/test/exclusion-list.test.mjs
 *
 * Both keepers run when they are imported, so the test takes the list and the
 * selection code out of the source text and evaluates that part alone, with a
 * clock it sets. No key, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KEEPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The source from the line that starts with `from` up to the one that starts with `to`. */
function slice(file, from, to) {
  const src = fs.readFileSync(path.join(KEEPER, file), 'utf8');
  const a = src.indexOf(`\n${from}`);
  const b = src.indexOf(`\n${to}`, a);
  assert.ok(a >= 0 && b > a, `${file}: "${from}" … "${to}" not found`);
  return src.slice(a, b);
}

/** update-nav.mjs as it runs on `day` (its own code asks the clock for the day). */
function nav(day) {
  class Clock extends Date {
    constructor(...a) { super(...(a.length ? a : [`${day}T00:00:00.000Z`])); }
  }
  const code = slice('update-nav.mjs', 'const EXCLUDE = new Set([', 'async function main()');
  return new Function('Date', `${code}\nreturn { EXCLUDE, LEGACY_EXCLUDE, LEGACY_EXCLUDE_UNTIL, EXCLUDE_FROM, isExcluded, targetWeights };`)(Clock);
}

/** The shared set of paper-index.mjs as it answers on `day`. */
function paper(day) {
  const code = slice('paper-index.mjs', 'const QX20_EXCLUDE_BASE = new Set([', '// qDEFI-specific additions');
  return new Function('todayUTC', `${code}\nreturn { QX20_EXCLUDE_BASE, QX20_LEGACY_EXCLUDE, QX20_LEGACY_EXCLUDE_UNTIL, QX20_EXCLUDE_FROM, QX20_EXCLUDE };`)(() => day);
}

const JANUARY = ['EURSAFO', 'USDY', 'U', 'OUSD', 'USDGO', 'RETH', 'JLP', 'WBNB'];

test('the eight January names are not excluded through 2026-12-31 and are from 2027-01-01', () => {
  assert.deepEqual(nav('2027-01-01').EXCLUDE_FROM.filter((e) => e.from === '2027-01-01').map((e) => e.symbol), JANUARY);
  for (const s of JANUARY) {
    for (const d of ['2026-10-01', '2026-12-28', '2026-12-31']) {
      assert.equal(nav(d).isExcluded(s), false, `update-nav ${s} ${d}`);
      assert.equal(paper(d).QX20_EXCLUDE.has(s), false, `paper-index ${s} ${d}`);
    }
    for (const d of ['2027-01-01', '2027-01-02', '2027-02-01', '2028-01-01']) {
      assert.equal(nav(d).isExcluded(s), true, `update-nav ${s} ${d}`);
      assert.equal(paper(d).QX20_EXCLUDE.has(s), true, `paper-index ${s} ${d}`);
    }
  }
});

test('the earlier dates stand: XAUT from 2026-10-01, the nine through 2026-09-30', () => {
  assert.equal(nav('2026-09-30').isExcluded('XAUT'), false);
  assert.equal(nav('2026-10-01').isExcluded('XAUT'), true);
  assert.equal(nav('2026-09-30').isExcluded('LTC'), true);
  assert.equal(nav('2026-10-01').isExcluded('LTC'), false);
  assert.equal(nav('2027-01-01').isExcluded('LTC'), false);
});

test('a ticker is matched whole: UNI, SUI, BNB, ETH and JUP stay in, and so do CRO and HTX', () => {
  for (const s of ['UNI', 'SUI', 'BNB', 'ETH', 'JUP', 'CRO', 'HTX']) assert.equal(nav('2027-01-01').isExcluded(s), false, s);
});

test('the two keepers carry the same list', () => {
  const n = nav('2027-01-01');
  const p = paper('2027-01-01');
  assert.deepEqual([...p.QX20_EXCLUDE_BASE].sort(), [...n.EXCLUDE].sort());
  assert.deepEqual([...p.QX20_LEGACY_EXCLUDE].sort(), [...n.LEGACY_EXCLUDE].sort());
  assert.equal(p.QX20_LEGACY_EXCLUDE_UNTIL, n.LEGACY_EXCLUDE_UNTIL);
  assert.deepEqual(p.QX20_EXCLUDE_FROM, n.EXCLUDE_FROM);
  assert.equal(n.EXCLUDE.size + n.EXCLUDE_FROM.length, 52); // the number rulebooks/qx20.md §1 states
});

// Made-up market: twenty incumbents M1…M20, of which M20 has fallen behind the
// eight and four other coins, so its seat is free at a reconstitution.
test('a seat that comes free goes to EURSAFO on the old list and to the next coin from 2027-01-01', () => {
  const caps = Object.fromEntries(Array.from({ length: 19 }, (_, i) => [`M${i + 1}`, 1000 - 10 * i]));
  JANUARY.forEach((s, i) => { caps[s] = 500 - i; });
  Object.assign(caps, { NEXT: 470, OTHER1: 460, OTHER2: 450, OTHER3: 440, M20: 100 });
  const market = Object.entries(caps).map(([symbol, marketCap]) => ({ symbol, marketCap, price: 1 }));
  const incumbents = Array.from({ length: 20 }, (_, i) => `M${i + 1}`);
  const added = (day) => nav(day).targetWeights(market, incumbents).map((w) => w.symbol).filter((s) => !incumbents.includes(s));
  assert.deepEqual(added('2026-12-31'), ['EURSAFO']);
  assert.deepEqual(added('2027-01-01'), ['NEXT']);
});
