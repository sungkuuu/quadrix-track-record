/**
 * The working-capital sleeve of the sleeve indexes (Barbell, Triens).
 *
 * The RULE (barbell.md §1, triens.md §1, owner 2026-09-21): the sleeve holds
 * fiat-backed, fully-reserved stablecoins whose issuer publishes an
 * attestation; interest-bearing forms are allowed. The list of names is an
 * anchored decision and does not exist yet, because there is no fiat-backed
 * stablecoin canonical on GIWA to put on it.
 *
 * The PAPER RECORD therefore cannot hold the sleeve's real assets. It holds a
 * PROXY instead, and says so on every record line (`wcProxy: "DTB3"`): a
 * synthetic $1 unit that accrues the 3-month Treasury bill rate daily,
 *
 *     unitValue *= (1 + r_d/100) ** (1/365)   for each day d
 *
 * where r_d is FRED's DTB3 print for that day, or the last print before it on
 * days FRED does not publish (weekends, holidays, and the two-to-three-day
 * publication lag). This is the same assumption the backtests ran on
 * (docs/research/barbell/barbell_common.py `cash_step`, mode 'tbill'), which
 * is why it is the proxy and not a zero-yield dollar: an interest-bearing
 * fully-reserved stablecoin is a claim on short Treasuries, so the T-bill rate
 * is the honest stand-in for its yield, gross of whatever the issuer keeps.
 *
 * What the proxy is NOT: it carries no issuer, no redemption, no depeg and no
 * spread to the bill. The real sleeve will differ by the issuer's cut and by
 * every risk a T-bill does not have. The record states the proxy so the
 * difference stays visible instead of being absorbed into the level.
 *
 * Source: FRED DTB3 (3-Month Treasury Bill, Secondary Market Rate, Discount
 * Basis, daily, percent per annum), https://fred.stlouisfed.org/series/DTB3.
 * There is no second source: every road below is that one series. After a
 * fresh local cache file for the run day, `loadDTB3` makes one attempt per
 * live road: the FRED API, only when its caller gives it an API key, then the
 * graph CSV. When no live read works it takes the most recent copy of the
 * series: the committed snapshot keeper/wc-snapshot/fred-dtb3.json, or a local
 * cache file whose last print is as late or later. It then returns `degraded`,
 * so the caller can say which copy it used and why. With no usable copy either,
 * it throws rather than guessing a rate.
 *
 * The snapshot is refreshed by a run that is not a dry run, right after a live
 * read, even if that run later fails before writing its line; a series that
 * ends earlier than the snapshot does not replace it. When a copy is used, a
 * day it holds a print for uses that print, and a day after its last print
 * carries that last print forward. No day is recomputed when FRED is read again.
 */
import fs from 'node:fs';
import path from 'node:path';

export const DTB3_CSV_URL = 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DTB3';
/** Needs a key: `&api_key=<key>` is appended at the call. */
export const DTB3_API_URL = 'https://api.stlouisfed.org/fred/series/observations?series_id=DTB3&file_type=json';
export const WC_PROXY_ID = 'DTB3';
/** Time limit of one live attempt; the same value as FETCH_TIMEOUT_MS in keeper/vol-sources.mjs. */
export const FETCH_TIMEOUT_MS = 30000;
const SNAPSHOT_FILE = 'fred-dtb3.json';
/** How the committed snapshot is named in a record line, whatever directory it was read from. */
const SNAPSHOT_NAME = `keeper/wc-snapshot/${SNAPSHOT_FILE}`;

/** Parses FRED's two-column CSV into { 'YYYY-MM-DD': ratePercent }.
 *
 *  A date with no print carries an EMPTY value field, not a '.' — 800 of the
 *  18,970 rows in the 2026-09-21 download look like `2026-07-03,` (holidays
 *  and the odd missing business day). An empty field must be dropped, not
 *  read as a number: `Number('')` is 0 in JavaScript, and a 0 here is not a
 *  gap, it is a day the working-capital sleeve silently earns nothing. That
 *  bug was in the first version of this file and cost 0.04 percentage points
 *  over one quarter's accrual before the output was checked against an
 *  independent computation of the same series. */
export function parseDTB3(csv) {
  const out = {};
  const lines = csv.trim().split('\n');
  for (const line of lines.slice(1)) {
    const [d, v] = line.split(',');
    if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d.trim())) continue;
    if (v == null || v.trim() === '' || v.trim() === '.') continue; // no print that day
    const r = Number(v);
    if (!Number.isFinite(r)) continue;
    out[d.trim()] = r;
  }
  return out;
}

/** Parses the FRED API's JSON body ({ count, observations: [{ date, value }] },
 *  values as strings) into the same shape as `parseDTB3`, with the same rule:
 *  a value that is '.', empty or not a number is a day with no print and is
 *  dropped, never read as 0. Throws on a body of another shape, and on one
 *  whose `count` says it holds fewer rows than the series has. */
export function parseDTB3Api(body) {
  const rows = body?.observations;
  if (!Array.isArray(rows)) throw new Error('no observations array in the body');
  if (Number(body.count) > rows.length) throw new Error(`truncated series: ${rows.length} of ${body.count} observations`);
  const out = {};
  for (const row of rows) {
    const d = String(row?.date ?? '').trim();
    const v = String(row?.value ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || v === '' || v === '.') continue; // no print that day
    const r = Number(v);
    if (Number.isFinite(r)) out[d] = r;
  }
  return out;
}

/** JSON.parse quotes a piece of the text in its error; this one does not. */
function parseApiText(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error('the body is not JSON');
  }
  return parseDTB3Api(body);
}

const lastPrintOf = (series) => Object.keys(series).reduce((a, b) => (b > a ? b : a), '');

/** Takes the API key out of a text: as given, as it is written in a URL and as
 *  it is written in JSON, in upper or lower case, and whatever follows `api_key=`. */
function redact(text, key) {
  let s = text;
  if (key) {
    const inUrl = encodeURIComponent(key);
    const normalized = new URL(`https://x/?k=${inUrl}`).search.slice('?k='.length);
    const forms = [key, inUrl, normalized, JSON.stringify(key).slice(1, -1)].sort((a, b) => b.length - a.length);
    for (const form of forms) s = s.replace(new RegExp(form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[key]');
  }
  return s.replace(/api_key=[^&\s"]+/gi, 'api_key=[key]');
}

/** One line of text for a failure, without the API key: a fetch error can
 *  carry the URL it was given. */
function failureText(e, key) {
  const cause = e?.cause?.code ?? e?.cause?.message;
  const s = `${e?.message ?? e}${cause ? ` (${cause})` : ''}`;
  return redact(s, key).replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** A saved copy of the series, or null (with a warning) when the file is not
 *  { 'YYYY-MM-DD': finite number, ... } with at least one entry. */
function readCopy(file, warn) {
  try {
    const series = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = series && typeof series === 'object' && !Array.isArray(series) ? Object.entries(series) : [];
    if (!entries.length || !entries.every(([d, r]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(r))) {
      throw new Error('not a date-to-rate series');
    }
    return series;
  } catch (e) {
    warn(`  ${path.basename(file)} is not a usable copy of DTB3 — ignored: ${failureText(e)}`);
    return null;
  }
}

/** The snapshot's bytes: prints only, dates ascending, one per line and no run
 *  date, so the same series always gives the same file. */
function snapshotText(series) {
  const lines = Object.keys(series).sort().map((d) => `  "${d}": ${JSON.stringify(series[d])}`);
  return `{\n${lines.join(',\n')}\n}\n`;
}

/** Refreshes the snapshot from a live read. Never replaces a copy whose last
 *  print is later (and then returns a note that says so, else null), never
 *  rewrites identical bytes, never fatal. */
function writeSnapshotFile(snapshotDir, series, warn) {
  const file = path.join(snapshotDir, SNAPSHOT_FILE);
  try {
    if (fs.existsSync(file)) {
      const old = readCopy(file, warn);
      if (old && lastPrintOf(old) > lastPrintOf(series)) {
        return (
          `FRED DTB3 as just read ends at ${lastPrintOf(series)}, earlier than ${SNAPSHOT_NAME} (${lastPrintOf(old)}): ` +
          'the snapshot is kept as it was, and this run uses the series just read'
        );
      }
      if (fs.readFileSync(file, 'utf8') === snapshotText(series)) return null;
    }
    fs.mkdirSync(snapshotDir, { recursive: true });
    fs.writeFileSync(file, snapshotText(series));
  } catch (e) {
    warn(`  could not write ${SNAPSHOT_NAME}: ${failureText(e)} (the series just read is used all the same)`);
  }
  return null;
}

/**
 * The series, by the first of these that has it:
 *   1. `${cacheDir}/fred-dtb3-${dateKey}.json`, when fresher than ttlMs;
 *   2. the FRED API, only when `apiKey` is not blank;
 *   3. the graph CSV;
 *   4. the most recent copy: the snapshot in `snapshotDir` or a
 *      `fred-dtb3-*.json` in `cacheDir`, whichever has the later last print
 *      (the cache file when they are equal).
 * Roads 2 and 3 get one attempt each, ended after `timeoutMs`; a thrown fetch,
 * a timeout, a non-2xx status, an unparsable body and an empty series all
 * count as failed. A series read live is cached and, with `writeSnapshot`,
 * saved as the snapshot. Throws when none of the four has the series.
 *
 * Returns { series, source, degraded, notes }. `degraded` is null unless road
 * 4 was used: then { copy, lastPrint, reasons }. `notes` names a live road
 * that failed before the other one worked, and a snapshot kept because the
 * live series ends earlier. The key is taken out of every failure text.
 */
export async function loadDTB3({
  cacheDir,
  dateKey,
  ttlMs = 24 * 60 * 60 * 1000,
  snapshotDir,
  writeSnapshot = false,
  apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = FETCH_TIMEOUT_MS,
  warn = console.warn,
}) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const fresh = path.join(cacheDir, `fred-dtb3-${dateKey}.json`);
  if (fs.existsSync(fresh) && Date.now() - fs.statSync(fresh).mtimeMs <= ttlMs) {
    return { series: JSON.parse(fs.readFileSync(fresh, 'utf8')), source: 'fred-dtb3 (cached)', degraded: null, notes: [] };
  }

  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  // The API road does not follow a redirect, so the key goes to that host only.
  const roads = [
    ...(key
      ? [{ name: 'api', source: 'fred-dtb3 (api)', url: `${DTB3_API_URL}&api_key=${encodeURIComponent(key)}`, parse: parseApiText, init: { redirect: 'error' } }]
      : []),
    { name: 'csv', source: 'fred-dtb3', url: DTB3_CSV_URL, parse: parseDTB3 },
  ];
  const reasons = [];
  for (const road of roads) {
    let series;
    try {
      const r = await fetchImpl(road.url, { ...road.init, signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      series = road.parse(await r.text());
      if (!Object.keys(series).length) throw new Error('empty DTB3 series');
    } catch (e) {
      reasons.push(`${road.name}: ${failureText(e, key)}`);
      continue;
    }
    try {
      fs.writeFileSync(fresh, JSON.stringify(series));
    } catch (e) {
      warn(`  could not write ${path.basename(fresh)}: ${failureText(e)}`);
    }
    const notes = reasons.map((why) => `FRED DTB3 read from ${road.name} after a failed attempt — ${why}`);
    const kept = writeSnapshot && snapshotDir ? writeSnapshotFile(snapshotDir, series, warn) : null;
    if (kept) notes.push(kept);
    return { series, source: road.source, degraded: null, notes };
  }

  let best = null;
  const consider = (file, copy, label) => {
    const series = readCopy(file, warn);
    if (!series) return;
    const lastPrint = lastPrintOf(series);
    if (!best || lastPrint >= best.lastPrint) best = { series, copy, lastPrint, source: label(lastPrint) };
  };
  const snapshot = snapshotDir ? path.join(snapshotDir, SNAPSHOT_FILE) : null;
  if (snapshot && fs.existsSync(snapshot)) {
    consider(snapshot, SNAPSHOT_NAME, (lastPrint) => `fred-dtb3 (snapshot ${SNAPSHOT_NAME}, last print ${lastPrint})`);
  }
  // After the snapshot and in name order, so an equal last print goes to the cache file.
  for (const f of fs.readdirSync(cacheDir).filter((n) => /^fred-dtb3-.*\.json$/.test(n)).sort()) {
    consider(path.join(cacheDir, f), f, () => `fred-dtb3 (stale cache ${f})`);
  }
  if (!best) {
    throw new Error(`FRED DTB3 unavailable and no usable copy in ${SNAPSHOT_NAME} or the local cache (fred-dtb3-*.json): ${reasons.join('; ')}`);
  }
  warn(`  FRED DTB3 not read (${reasons.join('; ')}) — using the saved copy ${best.copy}, last print ${best.lastPrint}`);
  return { series: best.series, source: best.source, degraded: { copy: best.copy, lastPrint: best.lastPrint, reasons }, notes: [] };
}

/** The last DTB3 print on or before `dateStr` (percent p.a.), or null if the
 *  series starts after it. Weekends, holidays and the publication lag all
 *  resolve here — the rule is "carry the last published rate forward". */
export function rateOn(series, dateStr, maxLookbackDays = 30) {
  let d = Date.parse(dateStr + 'T00:00:00Z');
  for (let i = 0; i <= maxLookbackDays; i++) {
    const key = new Date(d).toISOString().slice(0, 10);
    if (key in series) return { rate: series[key], asOf: key };
    d -= 86_400_000;
  }
  return { rate: null, asOf: null };
}

/**
 * The growth factor of one synthetic working-capital unit over (fromDate,
 * toDate] — one compounding step per calendar day, each at that day's carried
 * rate. Returns 1 when the dates are equal (a same-day re-run accrues nothing,
 * so re-running the keeper twice in a day cannot pay interest twice).
 */
export function accrue(series, fromDate, toDate) {
  let factor = 1;
  const days = [];
  let t = Date.parse(fromDate + 'T00:00:00Z') + 86_400_000;
  const end = Date.parse(toDate + 'T00:00:00Z');
  if (end < t - 86_400_000) throw new Error(`working capital: accrual runs backwards (${fromDate} -> ${toDate})`);
  let guard = 0;
  while (t <= end) {
    if (++guard > 4000) throw new Error('working capital: accrual window absurdly long — refusing to compound');
    const day = new Date(t).toISOString().slice(0, 10);
    const { rate, asOf } = rateOn(series, day);
    if (rate == null) throw new Error(`working capital: no DTB3 print on or before ${day}`);
    factor *= (1 + rate / 100) ** (1 / 365);
    days.push({ day, rate, rateAsOf: asOf });
    t += 86_400_000;
  }
  return { factor, days };
}
