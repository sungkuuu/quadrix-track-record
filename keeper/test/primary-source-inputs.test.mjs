/**
 * A name whose sources changed their label keeps its history: the listing age
 * counts from the previous listing (rulebooks/listing-successions.json), the
 * revenue map carries every adapter line that a line was split into, and
 * issuance is read on chain across the token's move to a new contract — with no
 * fallback to market-data supply, which is not comparable across that move.
 * The case is AERO (new contract 2026-10-22) and UNI (revenue line split
 * 2026-11-27). The thirteen names an archive node can read take their issuance
 * from the supply registry, and SKY is measured with unconverted MKR.
 *
 *   node --test keeper/test/primary-source-inputs.test.mjs
 *
 * paper-index.mjs runs main() on import, so the functions are lifted out of its
 * source text and run here with the repository's own tables and made-up market
 * data. No key, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as reconciliation from '../source-reconciliation.mjs';
import { rankingFor } from '../rulebook-schedule.mjs';
import { evaluateSpecialSituation } from '../special-situation.mjs';

const KEEPER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(KEEPER, 'paper-index.mjs'), 'utf8');
const json = (...p) => JSON.parse(fs.readFileSync(path.join(KEEPER, ...p), 'utf8'));
const rulebook = (f) => json('rulebooks', `${f}.json`);
const REGISTRY = json('supply', 'registry.json');
const WEEKLY = json('supply', 'supply-weekly.json');

/** The source text of each named function or arrow constant paper-index.mjs has. */
const textOf = (names) =>
  names
    .map((n) => {
      const start = SRC.search(new RegExp(`^(?:(?:async )?function ${n}\\(|const ${n} = \\()`, 'm'));
      if (start < 0) return '';
      const end = SRC.slice(start).search(/^(?:\}|\};)$/m);
      return SRC.slice(start, start + end + 2);
    })
    .join('\n');
/** `name`, with the other functions lifted beside it and `deps` as its globals. */
function lift(name, others, deps) {
  const args = { listingAgeDays: reconciliation.proxyAgeDays, ...deps };
  return new Function(...Object.keys(args), `${textOf([name, ...others])}\nreturn ${name};`)(...Object.values(args));
}
const HELPERS = ['predecessorOf', 'successionsUsed'];
const quiet = { log() {}, warn() {} };

// CoinGecko's rows as read 2026-12-28; OLD and YOUNG are made up.
const AERO = { id: 'aero', symbol: 'AERO', price: 0.4, marketCap: 318e6, volume24h: 24e6, circulatingSupply: 795e6, athDate: '2026-10-23T11:49:40.000Z', atlDate: '2026-12-05T13:10:30.000Z' };
const OLD = { id: 'old', symbol: 'OLD', price: 1, marketCap: 900e6, volume24h: 50e6, circulatingSupply: 900e6, athDate: '2021-05-01T00:00:00.000Z', atlDate: '2020-11-05T00:00:00.000Z' };
const YOUNG = { id: 'young', symbol: 'YOUNG', price: 1, marketCap: 700e6, volume24h: 50e6, circulatingSupply: 700e6, athDate: '2026-11-01T00:00:00.000Z', atlDate: '2026-09-01T00:00:00.000Z' };
const COINS = [OLD, YOUNG, AERO];

test('listing age: a name in the succession table counts from its previous listing, every other name as before', () => {
  assert.equal(Math.round(reconciliation.proxyAgeDays(AERO, '2027-01-01')), 1173);
  assert.equal(Math.round(reconciliation.proxyAgeDays({ ...AERO, id: 'aero-something-else' }, '2027-01-01')), 70);
  assert.equal(Math.round(reconciliation.proxyAgeDays(YOUNG, '2027-01-01')), 122);
  const r = reconciliation.reconciledListingAge(AERO, { dateAdded: '2024-02-02' }, '2027-01-01');
  assert.equal(Math.round(r.days), 1173);
  assert.equal(r.source, 'ath-atl-proxy');
  assert.equal(r.listingDateGecko, '2023-10-16');
  assert.equal(r.listingDateCmc, '2024-02-02');
});

test('the succession table holds AERO alone', () => {
  const t = json('rulebooks', 'listing-successions.json').successions;
  assert.deepEqual(t.map((s) => [s.symbol, s.coingeckoId, s.predecessorId, s.predecessorDate]), [['AERO', 'aero', 'aerodrome-finance', '2023-10-16']]);
});

test('qDEFI: AERO passes the age gate and the row and the line name the previous listing', async () => {
  const run = lift('computeQdefiMembers', ['bufferedMembership', ...HELPERS], {
    ...reconciliation, rankingFor, RULEBOOK: rulebook('qdefi'), console: quiet,
    fetchCoinGeckoCategory: async () => COINS,
    fetchDefiLlamaProtocols: async () => COINS.map((c) => ({ gecko_id: c.id, symbol: c.symbol, slug: c.id, category: 'Dexs' })),
    fetchDefiLlamaChains: async () => [],
    QX20_EXCLUDE: new Set(), QDEFI_EXTRA_EXCLUDE: new Set(), QDEFI_TOKEN_MAP: {}, printQdefiLedger() {},
  });
  const r = await run('2027-01-01', COINS, ['AERO', 'OLD']);
  const of = (s) => r.evaluated.find((e) => e.symbol === s);
  assert.equal(of('AERO').gate.ageOk, true);
  assert.equal(of('AERO').listingPredecessor, 'aerodrome-finance');
  assert.equal(of('OLD').listingPredecessor, undefined);
  assert.equal(of('YOUNG').gate.ageOk, false);
  assert.deepEqual(r.memberRows.map((m) => m.symbol).sort(), ['AERO', 'OLD']);
  assert.deepEqual(r.sourceStats.listingPredecessors, { AERO: 'aerodrome-finance' });
});

/** The weekly file as decided: points to 2026-12-27, whatever is added later. */
const DECIDED = Object.fromEntries(Object.entries(WEEKLY).map(([s, pts]) => [s, Object.fromEntries(Object.entries(pts).filter(([d]) => d <= '2026-12-27'))]));
const issuance = (deps = {}) =>
  lift('issuanceValue12m', [], {
    ...reconciliation, DAY: 86_400_000,
    daysBefore: (d, n) => new Date(Date.parse(d + 'T00:00:00Z') - n * 86_400_000).toISOString().slice(0, 10),
    coinGeckoHistoricalSupply: async () => 907_841_639,
    ...deps,
  });

test('AERO issuance is read on chain across the move, on the runs of 2027-01-01 to 2027-01-06', async () => {
  for (const d of ['2027-01-01', '2027-01-06']) {
    const r = await issuance()('AERO', 'aero', 0.4, 795e6, d, REGISTRY, DECIDED);
    assert.equal(r.source, 'onchain-registry', d);
    assert.ok(r.value > 140e6 && r.value < 150e6, `${d}: ${r.value}`);
  }
});

test('AERO with no usable weekly point stops the reconstitution; another name still falls back', async () => {
  const run = issuance();
  await assert.rejects(run('AERO', 'aero', 0.4, 795e6, '2027-01-07', REGISTRY, DECIDED), /AERO: no weekly supply points.*reconstitution stopped, no record written/);
  await assert.rejects(run('AERO', 'aero', 0.4, 795e6, '2027-01-01', REGISTRY, {}), /reconstitution stopped/);
  assert.equal((await run('CRV', 'curve-dao-token', 1, 1_000_000_000, '2027-01-06', REGISTRY, DECIDED)).source, 'onchain-registry');
  assert.equal((await run('CRV', 'curve-dao-token', 1, 1_000_000_000, '2027-01-07', REGISTRY, DECIDED)).source, 'coingecko');
});

test('at the 2027-01-01 reconstitution thirteen names take their issuance from the chain, in tokens', async () => {
  const expected = {
    AAVE: 0, AERO: 362_904_475, CAKE: 9_962_132, CRV: 109_330_174, CVX: 57_732, EUL: 0, GMX: 300_000,
    LDO: 0, PENDLE: 0, SKY: 261_854_622, SYRUP: 51_747_852, UNI: 0, VVV: 4_240_523,
  };
  const run = issuance();
  for (const [s, tokens] of Object.entries(expected)) {
    const r = await run(s, REGISTRY[s].coingecko_id, 1, 1, '2027-01-01', REGISTRY, DECIDED);
    assert.equal(r.source, 'onchain-registry', s);
    assert.equal(Math.round(r.value), tokens, s);
    const days = Object.keys(DECIDED[s]).sort().filter((d) => d >= '2025-12-28');
    assert.equal(days.length, 53, `${s}: one point a week`);
    assert.equal(days[52], '2026-12-27', s);
  }
  // every other name with a weekly series: census not finished, or VELO (its token became AERO)
  for (const s of Object.keys(DECIDED).filter((k) => Object.keys(DECIDED[k]).length && !(k in expected))) {
    assert.ok(s === 'VELO' || REGISTRY[s].census_status === 'incomplete', s);
    assert.equal((await run(s, 'x', 1, 1e12, '2027-01-01', REGISTRY, DECIDED)).source.startsWith('coingecko'), true, s);
  }
});

test('SKY is SKY outside the converters plus unconverted MKR at 24,000, less the protocol-controlled balance', () => {
  const e = REGISTRY.SKY;
  assert.equal(e.supply_model, 'composite');
  assert.equal(e.census_status, 'complete');
  assert.equal(e.composite.conversion_rate, 24_000);
  assert.equal(e.composite.source_token.symbol, 'MKR');
  assert.equal(e.composite.converter_addresses.length, 2);
  assert.equal(e.excluded_addresses.length, 1);
  const pts = Object.entries(WEEKLY.SKY);
  assert.ok(pts.length >= 209, `${pts.length} points`);
  for (const [d, p] of pts) {
    const total = p.sky_total_supply_raw - p.sky_held_by_converters + 24_000 * p.mkr_outstanding;
    assert.ok(Math.abs(total - p.total) < 1, d);
    assert.ok(Math.abs(p.total - p.excluded - p.circulating) < 1, d);
  }
});

test('every point of AERO since the move is new supply outside the migration contracts plus old supply not yet exchanged', () => {
  const pts = Object.entries(WEEKLY.AERO).filter(([d]) => d > '2026-10-11');
  assert.ok(pts.length >= 11, `${pts.length} points`);
  for (const [d, p] of pts) {
    const sum = p.new_aero_total_supply_raw - p.new_aero_held_by_migration + REGISTRY.AERO.composite.conversion_rate * p.old_aero_outstanding;
    assert.ok(Math.abs(sum - p.circulating) < 1, d);
  }
});

test('the revenue map carries the old and the new adapter lines of AERO, and the three of UNI', () => {
  const slugs = (s) => json('rulebooks', 'qrev-protocol-map.json').filter((r) => r.sym === s).map((r) => r.slug).sort();
  assert.deepEqual(slugs('AERO'), ['aero-basic', 'aero-slipstream', 'aerodrome-slipstream', 'aerodrome-v1']);
  assert.deepEqual(slugs('UNI'), ['uniswap-v2', 'uniswap-v3', 'uniswap-v4']);
  assert.deepEqual(slugs('VELO'), ['velodrome-v2', 'velodrome-v3']);
});

test('the daily trigger log reads the added points from 2027-01-01, not before', async () => {
  const measured = async (date) => {
    const run = lift('logSpecialSituation', [], {
      fs, path, HERE: KEEPER, console: quiet, evaluateSpecialSituation, RULEBOOK: rulebook('qrev'),
      fetchSecondSource24h: async () => new Map(), fetchSymbolTvlSeries: async () => null,
    });
    const res = await run(['AERO', 'CAKE', 'SKY', 'UNI'], new Map(COINS.map((c) => [c.symbol, c])), date);
    return res.triggers[1];
  };
  const before = await measured('2026-12-31');
  assert.equal(before.evaluated, false);
  assert.equal(before.latestSnapshot, '2026-09-13');
  assert.deepEqual(before.notMeasured.stale, ['AERO', 'SKY', 'UNI']);
  assert.deepEqual(before.notMeasured.noSeries, ['CAKE']);
  const after = await measured('2027-01-01');
  assert.equal(after.measured, 4);
});
