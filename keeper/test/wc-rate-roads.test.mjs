/**
 * The roads to FRED DTB3 (keeper/working-capital.mjs `loadDTB3`): cache file,
 * FRED API, graph CSV, saved copy — and what a Barbell run does on a day it
 * had to use a saved copy (keeper/paper-index.mjs `reportWcDegraded`).
 *
 * The unit tests inject `fetchImpl` and work in temp directories. The API
 * bodies here are written to the shape on FRED's documentation page
 * (https://fred.stlouisfed.org/docs/api/fred/series_observations.html); no
 * response to a call with a key was available to copy. The timeout tests and
 * the redirect test talk to a server on 127.0.0.1. The Barbell runs are
 * real runs of the script in a temp copy of the keeper, with no keeper key, the
 * FRED hosts answered from fixtures, every other fetch rejected and the clock
 * fixed, so nothing in this repository changes and nothing is sent.
 *
 *   node --test --test-concurrency=1 keeper/test/wc-rate-roads.test.mjs
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as wc from '../working-capital.mjs';

const { loadDTB3, parseDTB3, rateOn, accrue } = wc;
const KEEPER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.join(KEEPER, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-roads-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const KEY = 'k3y+Dist/inctive=0123456789abcdef';
const SNAP = 'keeper/wc-snapshot/fred-dtb3.json';
const S = { '2026-12-14': 4.28, '2026-12-15': 4.28, '2026-12-16': 4.27, '2026-12-17': 4.29 };
const csvOf = (s) => 'observation_date,DTB3\n' + Object.entries(s).map(([d, v]) => `${d},${v}`).join('\n') + '\n';
const apiOf = (s, extra = {}) => {
  const observations = Object.entries(s).map(([date, value]) => ({ realtime_start: '2026-12-22', realtime_end: '2026-12-22', date, value: String(value) }));
  return JSON.stringify({ count: observations.length, offset: 0, limit: 100000, observations, ...extra });
};
const ok = (body) => new Response(body, { status: 200 });
const isApi = (url) => new URL(url).host === 'api.stlouisfed.org';

let n = 0;
/** One temp cache + snapshot directory, and a loader that records calls and warnings. */
function env({ snapshot, caches = {}, api, csv }) {
  const dir = path.join(TMP, String(n++));
  const cacheDir = path.join(dir, 'cache');
  const snapshotDir = path.join(dir, 'wc-snapshot');
  const snapFile = path.join(snapshotDir, 'fred-dtb3.json');
  fs.mkdirSync(cacheDir, { recursive: true });
  if (snapshot !== undefined) {
    fs.mkdirSync(snapshotDir);
    fs.writeFileSync(snapFile, typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot));
  }
  for (const [f, s] of Object.entries(caches)) fs.writeFileSync(path.join(cacheDir, f), typeof s === 'string' ? s : JSON.stringify(s));
  const calls = [];
  const warnings = [];
  const fetchImpl = async (url, init) => {
    calls.push(isApi(url) ? 'api' : 'csv');
    const road = isApi(url) ? api : csv;
    if (!road) throw new TypeError('fetch failed');
    return road(url, init);
  };
  const load = (opts = {}) =>
    loadDTB3({ cacheDir, dateKey: '2026-12-22', snapshotDir, fetchImpl, warn: (m) => warnings.push(String(m)), ...opts });
  return { cacheDir, snapshotDir, snapFile, calls, warnings, load };
}
const read = (f) => fs.readFileSync(f, 'utf8');

test('API parser: a missing print is dropped, never 0; a real 0 and other numbers are kept', () => {
  const observations = [
    { date: '2026-01-01', value: '.' }, { date: '2026-01-02', value: '' }, { date: '2026-01-03', value: ' ' }, { date: '2026-01-04', value: 'n/a' },
    { date: '2026-01-05', value: null }, { date: '2026-01-06' }, { date: 'x', value: '1' }, { date: '2026-01-07', value: '0.00' }, { date: '2026-01-08', value: '4.25' },
    { date: '2026-01-09', value: '-0.05' },
  ];
  assert.deepEqual(wc.parseDTB3Api({ count: observations.length, observations }), { '2026-01-07': 0, '2026-01-08': 4.25, '2026-01-09': -0.05 });
  assert.throws(() => wc.parseDTB3Api({ count: 11, observations }), /truncated series: 10 of 11/);
  for (const bad of [null, {}, { observations: 'x' }]) assert.throws(() => wc.parseDTB3Api(bad), /no observations array/);
  assert.deepEqual(wc.parseDTB3Api(JSON.parse(apiOf(S))), parseDTB3(csvOf(S)), 'the two parsers agree on one series');
});

test('with a key the API answers and the CSV is not called', async () => {
  let asked;
  const e = env({ api: (url) => ((asked = new URL(url)), ok(apiOf(S))) });
  const r = await e.load({ apiKey: ` ${KEY}\n` });
  assert.deepEqual(r, { series: S, source: 'fred-dtb3 (api)', degraded: null, notes: [] });
  assert.deepEqual(e.calls, ['api']);
  assert.equal(asked.pathname, '/fred/series/observations');
  assert.deepEqual(Object.fromEntries(asked.searchParams), { series_id: 'DTB3', api_key: KEY, file_type: 'json' });
});

const API_FAILURES = {
  throw: [() => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }); }, /fetch failed \(ECONNRESET\)/],
  timeout: [() => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }, /timeout/],
  403: [() => new Response('<html>', { status: 403 }), /HTTP 403/],
  'bad JSON': [() => ok('<html>'), /body is not JSON$/],
  'other JSON': [() => ok('{"error_code":400}'), /no observations array/],
  empty: [() => ok(apiOf({})), /empty DTB3 series/],
  'only missing prints': [() => ok(apiOf({ '2026-12-17': '.' })), /empty DTB3 series/],
  truncated: [() => ok(apiOf(S, { count: 5 })), /truncated series: 4 of 5/],
};
for (const [name, [api, why]] of Object.entries(API_FAILURES)) {
  test(`API road fails (${name}): the CSV is used, not degraded, one note names the API failure`, async () => {
    const e = env({ api, csv: () => ok(csvOf(S)) });
    const r = await e.load({ apiKey: KEY });
    assert.deepEqual([r.series, r.source, r.degraded, e.calls], [S, 'fred-dtb3', null, ['api', 'csv']]);
    assert.equal(r.notes.length, 1);
    assert.match(r.notes[0], /api: /);
    assert.match(r.notes[0], why);
  });
}

test('without a key (undefined, empty, blank) the API host is never called', async () => {
  for (const apiKey of [undefined, '', '   ']) {
    const e = env({ csv: () => ok(csvOf(S)) });
    const r = await e.load({ apiKey });
    assert.deepEqual([e.calls, r.source, r.notes, r.degraded], [['csv'], 'fred-dtb3', [], null]);
  }
});

test('both live roads fail: the snapshot is used, named exactly, and not touched', async () => {
  const e = env({ snapshot: S, api: () => new Response('', { status: 500 }), csv: () => new Response('', { status: 403 }) });
  const before = read(e.snapFile);
  const r = await e.load({ apiKey: KEY, writeSnapshot: true });
  assert.deepEqual(r, {
    series: S,
    source: `fred-dtb3 (snapshot ${SNAP}, last print 2026-12-17)`,
    degraded: { copy: SNAP, lastPrint: '2026-12-17', reasons: ['api: HTTP 500', 'csv: HTTP 403'] },
    notes: [],
  });
  assert.equal(read(e.snapFile), before);
  assert.deepEqual(fs.readdirSync(e.cacheDir), [], 'a saved copy is not re-saved as a fresh cache file');
  assert.equal(e.warnings.length, 1);
});

test('snapshot vs stale cache: the later last print wins, a tie goes to the cache file', async () => {
  const older = { '2026-12-10': 4.25 };
  const cases = [
    [S, { 'fred-dtb3-2026-12-11.json': older }, SNAP, '2026-12-17'],
    [older, { 'fred-dtb3-2026-12-18.json': S }, 'fred-dtb3-2026-12-18.json', '2026-12-17'],
    [S, { 'fred-dtb3-2026-12-18.json': S }, 'fred-dtb3-2026-12-18.json', '2026-12-17'],
    // by last print, not by file name
    [older, { 'fred-dtb3-2026-12-18.json': S, 'fred-dtb3-2026-12-19.json': older }, 'fred-dtb3-2026-12-18.json', '2026-12-17'],
    // an unreadable cache file does not hide a good copy
    [older, { 'fred-dtb3-2026-12-19.json': '{' }, SNAP, '2026-12-10'],
  ];
  for (const [snapshot, caches, copy, lastPrint] of cases) {
    const r = await env({ snapshot, caches }).load({ ttlMs: -1 });
    assert.deepEqual([r.degraded.copy, r.degraded.lastPrint], [copy, lastPrint]);
    if (copy !== SNAP) assert.equal(r.source, `fred-dtb3 (stale cache ${copy})`);
  }
});

test('a malformed copy counts as absent; with nothing else the run throws and names both places', async () => {
  for (const snapshot of [undefined, '', '{', '[]', '{}', 'null', '"x"', '[4.2]', '{"2026-12-17":"4.29"}', '{"2026-12-17":null}', '{"Dec 17":4.29}']) {
    const e = env({ snapshot, caches: { 'fred-dtb3-2026-12-18.json': 'null' } });
    await assert.rejects(e.load(), (err) => {
      assert.match(err.message, /FRED DTB3 unavailable/);
      assert.ok(err.message.includes(SNAP) && err.message.includes('local cache (fred-dtb3-*.json)') && err.message.includes('csv: fetch failed'), err.message);
      return true;
    });
    assert.equal(e.warnings.length, snapshot === undefined ? 1 : 2);
  }
});

test('the key is in no error, note, reason or warning, even when fetch repeats the URL', async () => {
  const leak = (url) => { throw new TypeError(`request to ${url} failed for ${KEY}`, { cause: new Error(`connect ${url}`) }); };
  const texts = [];
  const used = env({ api: leak, csv: () => ok(csvOf(S)) });
  texts.push(JSON.stringify(await used.load({ apiKey: KEY })), ...used.warnings);
  const degraded = env({ snapshot: S, api: leak });
  texts.push(JSON.stringify(await degraded.load({ apiKey: KEY })), ...degraded.warnings);
  const none = env({ api: leak });
  const err = await none.load({ apiKey: KEY }).then(() => assert.fail('must throw'), (e) => e);
  assert.equal(err.cause, undefined);
  texts.push(err.message, err.stack, ...none.warnings);
  assert.ok(texts.some((t) => t.includes('[key]')), 'the failure is still described');
  for (const t of texts) for (const k of [KEY, encodeURIComponent(KEY), KEY.slice(0, 12), encodeURIComponent(KEY).slice(0, 12)]) assert.ok(!t.includes(k), t);
});

test('the key is taken out in every form: other characters, a normalized or upper-cased URL, JSON', async () => {
  const parts = ['q1w2e3', 'r4t5y6', 'u7i8o9', 'p0a1s2', 'd3f4g5', 'h6j7k8', 'l9z0x1'];
  const seps = ["'", ')', ' ', '"', '+', '/'];
  const key = parts.map((p, i) => p + (seps[i] ?? '')).join('');
  const forms = {
    raw: (u) => u,
    'the key alone': () => key,
    normalized: (u) => new URL(u).href,
    'upper case': (u) => new URL(u).href.toUpperCase(),
    'query only': (u) => new URL(u).search,
    'json of the URL': (u) => JSON.stringify({ u: new URL(u).href }),
    'json of the key': () => JSON.stringify({ key }),
  };
  for (const [name, form] of Object.entries(forms)) {
    const e = env({ api: (u) => { throw new Error(`bad ${form(u)}`, { cause: { message: form(u) } }); } });
    const err = await e.load({ apiKey: key }).then(() => assert.fail('must throw'), (x) => x);
    assert.match(err.message, /api: bad /);
    for (const p of parts) assert.ok(!err.message.toLowerCase().includes(p), `${name}: ${err.message}`);
  }
});

test('the API road does not follow a redirect: the key goes to that host only; the CSV road runs', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/api') res.writeHead(302, { location: '/elsewhere' });
    res.end(apiOf(S));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    let csvInit;
    const e = env({ api: (_, init) => fetch(`http://127.0.0.1:${server.address().port}/api`, init), csv: (_, init) => ((csvInit = init), ok(csvOf(S))) });
    const r = await e.load({ apiKey: KEY });
    assert.equal(r.source, 'fred-dtb3');
    assert.match(r.notes[0], /api: .*redirect/);
    assert.deepEqual(seen, ['/api']);
    assert.equal(csvInit.redirect, undefined, 'the CSV request is as before');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('timeout: a server that never answers, or stalls in the body, is left at timeoutMs and the next road runs', async () => {
  const server = http.createServer((req, res) => { if (req.url === '/body') { res.writeHead(200); res.write('{'); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    for (const where of ['/headers', '/body']) {
      const e = env({ api: (_, init) => fetch(`http://127.0.0.1:${server.address().port}${where}`, init), csv: () => ok(csvOf(S)) });
      const t0 = Date.now();
      const r = await e.load({ apiKey: KEY, timeoutMs: 150 });
      assert.ok(Date.now() - t0 < 5000);
      assert.equal(r.source, 'fred-dtb3');
      assert.match(r.notes[0], /timeout/);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
  assert.equal(wc.FETCH_TIMEOUT_MS, 30000);
});

test('snapshot writing: only when asked, only from a live read, stable bytes, one line per print', async () => {
  const shuffled = { '2026-12-16': 4.27, '2026-12-14': 4.28, '2026-12-17': 4.29, '2026-12-15': 4.28 };
  const off = env({ csv: () => ok(csvOf(S)) });
  await off.load();
  assert.ok(!fs.existsSync(off.snapFile));

  let now = shuffled;
  const e = env({ csv: () => ok(csvOf(now)), api: () => ok(apiOf(now)) });
  const go = (extra = {}) => e.load({ writeSnapshot: true, ttlMs: -1, ...extra });
  await go();
  const first = read(e.snapFile);
  assert.equal(first, '{\n  "2026-12-14": 4.28,\n  "2026-12-15": 4.28,\n  "2026-12-16": 4.27,\n  "2026-12-17": 4.29\n}\n');
  assert.deepEqual(JSON.parse(first), S);
  fs.utimesSync(e.snapFile, 1, 1);
  await go({ apiKey: KEY, dateKey: '2026-12-23' });
  assert.equal(read(e.snapFile), first);
  assert.equal(fs.statSync(e.snapFile).mtimeMs, 1000, 'identical bytes are not rewritten');

  now = { ...S, '2026-12-18': 4.3 };
  await go();
  assert.equal(read(e.snapFile).split('\n').length, first.split('\n').length + 1);
  const grown = read(e.snapFile);
  now = S; // a live answer that ends earlier than the copy
  const r = await go();
  assert.deepEqual([r.series, r.degraded, r.notes.length], [S, null, 1]);
  assert.ok(r.notes[0].includes(`ends at 2026-12-17, earlier than ${SNAP} (2026-12-18)`), r.notes[0]);
  assert.equal(read(e.snapFile), grown, 'never regresses');
});

test('snapshot writing: a cached day and a saved copy write nothing; a malformed snapshot is replaced; a failed write is not fatal', async () => {
  const cached = env({ caches: { 'fred-dtb3-2026-12-22.json': S } });
  assert.equal((await cached.load({ writeSnapshot: true })).source, 'fred-dtb3 (cached)');
  assert.ok(!fs.existsSync(cached.snapFile));
  assert.deepEqual(cached.calls, []);

  const stale = env({ caches: { 'fred-dtb3-2026-12-18.json': S } });
  assert.ok((await stale.load({ writeSnapshot: true })).degraded);
  assert.ok(!fs.existsSync(stale.snapFile));

  const broken = env({ snapshot: '{', csv: () => ok(csvOf(S)) });
  await broken.load({ writeSnapshot: true });
  assert.deepEqual(JSON.parse(read(broken.snapFile)), S);

  const blocked = env({ csv: () => ok(csvOf(S)) });
  fs.writeFileSync(blocked.snapshotDir, 'a file where the directory should be');
  assert.equal((await blocked.load({ writeSnapshot: true })).source, 'fred-dtb3');
  assert.match(blocked.warnings.join('\n'), /could not write keeper\/wc-snapshot/);
});

test('the saved copy gives the same rates and the same accrual as the series it was made from', async () => {
  const series = {};
  for (let t = Date.UTC(2026, 7, 3), i = 0; i < 100; i++, t += 86_400_000) {
    if (![0, 6].includes(new Date(t).getUTCDay()) && i % 17) series[new Date(t).toISOString().slice(0, 10)] = Math.round((4 + Math.sin(i) / 3) * 100) / 100;
  }
  const e = env({ csv: () => ok(csvOf(series)) });
  await e.load({ writeSnapshot: true });
  fs.rmSync(e.cacheDir, { recursive: true });
  const back = await loadDTB3({ cacheDir: e.cacheDir, dateKey: 'x', snapshotDir: e.snapshotDir, fetchImpl: () => { throw new Error('offline'); }, warn: () => {} });
  assert.equal(back.degraded.copy, SNAP);
  assert.deepEqual(accrue(back.series, '2026-08-10', '2026-11-20'), accrue(series, '2026-08-10', '2026-11-20'));
  for (let t = Date.UTC(2026, 7, 1); t < Date.UTC(2026, 11, 20); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    assert.deepEqual(rateOn(back.series, d), rateOn(series, d));
  }
});

test('a copy whose last print is more than 30 days before the day stops the accrual', async () => {
  const { series } = await env({ snapshot: { '2026-11-01': 4.1 } }).load();
  assert.equal(accrue(series, '2026-11-30', '2026-12-01').days[0].rateAsOf, '2026-11-01'); // 30 days
  assert.throws(() => accrue(series, '2026-12-01', '2026-12-02'), /no DTB3 print on or before 2026-12-02/); // 31 days
});

test('the committed snapshot is a usable series in the form the keeper writes', async () => {
  const committed = path.join(KEEPER, 'wc-snapshot', 'fred-dtb3.json');
  const text = read(committed);
  const series = JSON.parse(text);
  const e = env({ csv: () => ok(csvOf(series)) });
  await e.load({ writeSnapshot: true });
  assert.equal(read(e.snapFile), text);
});

// ------------------------------------------------- a real, non-dry Barbell run
const DAY = '2026-12-22';
/** Fixes the child's clock and answers only the FRED hosts, from fixtures: a
 *  body (HTTP 200) or a status. Everything else, and a road with no fixture,
 *  is a failed fetch. Each FRED call is written to stderr as `[fred] <host>`. */
const preload = (fred) => 'data:text/javascript,' + encodeURIComponent(`
  const Real = Date, T = Real.parse('${DAY}T01:00:00Z');
  globalThis.Date = class extends Real { constructor(...a) { a.length ? super(...a) : super(T); } static now() { return T; } };
  const fred = ${JSON.stringify(fred)};
  globalThis.fetch = async (url) => {
    const { host } = new URL(url);
    if (host.endsWith('stlouisfed.org')) process.stderr.write('[fred] ' + host + '\\n');
    const a = fred[host];
    if (a === undefined) throw new TypeError('fetch failed');
    return typeof a === 'number' ? new Response('', { status: a }) : new Response(a);
  };
`);
const CSV_HOST = 'fred.stlouisfed.org';
const API_HOST = 'api.stlouisfed.org';

/** A copy of what the Barbell leg needs, in a temp root: the script resolves
 *  every path from its own place, so its record and state are the copy's. The
 *  rulebook copy has no basket vault, so there is no chain read. */
function sandbox({ dtb3Cache, snapshot, fred = {}, apiKey = '', anchors, lastAccrual = '2026-12-19' }) {
  const root = path.join(TMP, `root-${n++}`);
  const keeper = path.join(root, 'keeper');
  for (const d of ['cache', 'wc-snapshot']) fs.mkdirSync(path.join(keeper, d), { recursive: true });
  fs.mkdirSync(path.join(root, 'trackrecord'));
  for (const f of fs.readdirSync(KEEPER)) if (f.endsWith('.mjs') && !f.endsWith('.test.mjs')) fs.copyFileSync(path.join(KEEPER, f), path.join(keeper, f));
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(root, 'package.json'));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(root, 'node_modules'));
  const put = (f, v) => fs.writeFileSync(path.join(root, f), JSON.stringify(v));
  fs.cpSync(path.join(KEEPER, 'rulebooks'), path.join(keeper, 'rulebooks'), { recursive: true });
  const rb = JSON.parse(read(path.join(KEEPER, 'rulebooks', 'barbell.json')));
  rb.basket.vault = null;
  put('keeper/rulebooks/barbell.json', rb);
  put('keeper/state-barbell.json', {
    level: 100, sleeves: { monetary: { units: { BTC: 0.0006 } }, workingCapital: { units: 40, unitValue: 1.009, lastAccrual, proxy: 'DTB3' } },
    targets: { monetary: 0.6, workingCapital: 0.4 }, seats: null, lastReconQuarter: '2026Q4', onNotice: [], stalePrices: {},
  });
  fs.writeFileSync(path.join(root, 'trackrecord', 'record-barbell.jsonl'), JSON.stringify({ seq: 79, date: lastAccrual, hash: 'ab'.repeat(32) }) + '\n');
  put(`keeper/cache/cg-markets-top500-${DAY}.json`, [{ id: 'bitcoin', symbol: 'BTC', price: 100000, marketCap: 1e12, volume24h: 1e9 }]);
  for (const [f, s] of Object.entries(dtb3Cache ?? {})) put(`keeper/cache/${f}`, s);
  // Fixture mtimes sit at the child's fixed clock, so today's files are fresh to it.
  for (const f of fs.readdirSync(path.join(keeper, 'cache'))) fs.utimesSync(path.join(keeper, 'cache', f), new Date(`${DAY}T00:59:00Z`), new Date(`${DAY}T00:59:00Z`));
  if (snapshot) put('keeper/wc-snapshot/fred-dtb3.json', snapshot);
  if (anchors) fs.writeFileSync(path.join(root, 'trackrecord', 'anchors-barbell.jsonl'), anchors.map((l) => JSON.stringify(l) + '\n').join(''));
  const summary = path.join(root, 'summary.md');
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['--import', preload(fred), path.join(keeper, 'paper-index.mjs'), '--index', 'barbell', ...args], {
      encoding: 'utf8', timeout: 120_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, FRED_API_KEY: apiKey, GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary },
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}`, stderr: r.stderr };
  };
  const records = () => read(path.join(root, 'trackrecord', 'record-barbell.jsonl')).trim().split('\n').map((l) => JSON.parse(l));
  const snapFile = path.join(keeper, 'wc-snapshot', 'fred-dtb3.json');
  return { root, keeper, run, records, summary, snapFile, state: () => read(path.join(keeper, 'state-barbell.json')) };
}

test('Barbell, live run on a saved copy: same line and state as a normal day, source named, last message says so, exit 1', () => {
  const normal = sandbox({ dtb3Cache: { [`fred-dtb3-${DAY}.json`]: S } });
  const n0 = normal.run();
  assert.equal(n0.status, 0, n0.out); // control: nothing else in this sandbox makes the run fail
  assert.doesNotMatch(n0.out, /saved copy/);

  for (const [given, copy, source] of [
    [{ dtb3Cache: { 'fred-dtb3-2026-12-18.json': S } }, 'fred-dtb3-2026-12-18.json', 'fred-dtb3 (stale cache fred-dtb3-2026-12-18.json)'],
    [{ snapshot: S }, SNAP, `fred-dtb3 (snapshot ${SNAP}, last print 2026-12-17)`],
  ]) {
    const box = sandbox(given);
    const r = box.run();
    assert.equal(r.status, 1, r.out);
    const rec = box.records();
    assert.equal(rec.length, 2);
    assert.equal(rec[1].seq, 80);
    assert.equal(rec[1].sources.workingCapital.source, source);
    const strip = ({ hash, sources, ...rest }) => ({ ...rest, sources: { ...sources, workingCapital: { ...sources.workingCapital, source: null } } });
    assert.deepEqual(strip(rec[1]), strip(normal.records()[1]));
    assert.equal(box.state(), normal.state());

    const last = r.stderr.trim().split('\n').at(-1);
    for (const part of ['qDUO record #80 (2026-12-22) WAS written and NOT anchored this run', copy, 'last print 2026-12-17', 'csv: fetch failed', 'fails on purpose']) assert.ok(last.includes(part), last);
    assert.match(r.out, /^::error title=qDUO working-capital rate from a saved copy::/m);
    assert.match(read(box.summary), /WAS written/);
    // Said early too, before the line is written: a later step could throw.
    const early = r.out.indexOf(`::warning title=qDUO working-capital rate::FRED DTB3 not read (csv: fetch failed) — this run uses the saved copy ${copy}, last print 2026-12-17`);
    assert.ok(early >= 0 && early < r.out.indexOf('qDUO #80 2026-12-22 level='), r.out);
  }
});

test('Barbell, live CSV answer: a live run writes the snapshot, a dry run does not; both exit 0', () => {
  const fred = { [CSV_HOST]: csvOf(S) };
  const live = sandbox({ fred });
  const r = live.run();
  assert.equal(r.status, 0, r.out);
  assert.equal(live.records()[1].sources.workingCapital.source, 'fred-dtb3');
  assert.deepEqual(JSON.parse(read(live.snapFile)), S);
  assert.doesNotMatch(r.out, /::warning title=qDUO working-capital/);

  const dry = sandbox({ fred });
  const d = dry.run('--dry-run');
  assert.equal(d.status, 0, d.out);
  assert.match(d.out, /\[fred-dtb3\]/, 'the dry run read the CSV');
  assert.deepEqual(fs.readdirSync(path.dirname(dry.snapFile)), []);
});

test('Barbell, live CSV that ends earlier than the snapshot: used, snapshot kept, one warning annotation, exit 0', () => {
  const newer = { ...S, '2026-12-18': 4.3 };
  const box = sandbox({ snapshot: newer, fred: { [CSV_HOST]: csvOf(S) } });
  const r = box.run();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^::warning title=qDUO working-capital rate::FRED DTB3 as just read ends at 2026-12-17, earlier than .*\(2026-12-18\)/m);
  assert.equal(box.records()[1].sources.workingCapital.rateAsOf, '2026-12-17');
  assert.deepEqual(JSON.parse(read(box.snapFile)), newer);
});

test('Barbell on a saved copy whose line has its anchor entry: the last message says written and anchored', () => {
  const first = sandbox({ snapshot: S });
  first.run();
  const { hash } = first.records()[1]; // the clock is fixed, so a second run writes the same line
  const box = sandbox({ snapshot: S, anchors: [{ date: DAY, seq: 80, headHash: hash, txHash: '0x' + 'ab'.repeat(32) }] });
  const r = box.run();
  assert.equal(r.status, 1, r.out);
  assert.equal(box.records()[1].hash, hash);
  assert.match(r.stderr.trim().split('\n').at(-1), /^qDUO record #80 \(2026-12-22\) WAS written and anchored\. /);
});

test('the record script gives the loader no key: with FRED_API_KEY set, the API is not called', () => {
  const box = sandbox({ apiKey: KEY, fred: { [API_HOST]: apiOf(S), [CSV_HOST]: csvOf(S) } });
  const r = box.run();
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.out.match(/^\[fred\] .*$/gm), [`[fred] ${CSV_HOST}`]);
  assert.equal(box.records()[1].sources.workingCapital.source, 'fred-dtb3');
});

test('Barbell, dry run on a saved copy: the notice is a warning, exit 0, no snapshot written', () => {
  const box = sandbox({ dtb3Cache: { 'fred-dtb3-2026-12-18.json': S } });
  const r = box.run('--dry-run');
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^::warning title=qDUO working-capital rate from a saved copy::/m);
  assert.match(r.stderr.trim().split('\n').at(-1), /^qDUO dry run: line #0 .* keeper\/dryrun\/ only, not to the record\. .*A live run would fail its step here on purpose\.$/);
  assert.doesNotMatch(r.out, /WAS written/);
  assert.equal(box.records().length, 1);
  assert.deepEqual(fs.readdirSync(path.join(box.keeper, 'wc-snapshot')), []);
});

test('Barbell, live run with a copy too old to use: no line, no state change, exit 1', () => {
  const box = sandbox({ snapshot: { '2026-11-20': 4.1 } });
  const before = box.state();
  const r = box.run();
  assert.equal(r.status, 1);
  assert.match(r.out, /no DTB3 print on or before 2026-12-21/);
  assert.equal(box.records().length, 1);
  assert.equal(box.state(), before);
});
