/**
 * Watchdog for the things that fail silently.
 *
 * The daily record and the qX20 keeper run on schedules that GitHub delays by
 * hours; a run that never starts raises no failure. This checks the *outputs*:
 *
 *   1. the LIVE record is not stale (latest record landed within 30h of the
 *      close of the day it covers),
 *   2. every LIVE record has an anchor with a txHash,
 *   3. the keeper has posted a NAV mark within 12h,
 *   4. the anchoring account still holds gas,
 *   5. the paper indexes, the leverage levels and the qVOL realized line are
 *      fresh and anchored (scripts/watchdog-series.mjs: a series past its
 *      inception with no file 16h after its first line's day began, a last
 *      line more than 40h old unless it ended in a model liquidation, a line
 *      without an anchor),
 *   6. the qVOL realized line verifies: scripts/verify.mjs --recompute-only
 *      --series qvol (hashes, chain, every value recomputed, the decision
 *      binding; no network) — a fresh, anchored line can still be wrong,
 *   7. the check the site gives its visitors passes: the verifier the site
 *      serves, run on the site's copy of this record (scripts/watchdog-site.mjs)
 *      — a copy can be wrong while every file here is right. A verifier that is
 *      no version from this repository is not run, and trips the check.
 *
 * Exit 1 with a report on stdout when anything trips; the workflow turns that
 * into an issue. `--simulate <check>` trips one check on purpose so the alert
 * path itself can be tested — an untested alarm is not an alarm.
 * `--site <url>` points check 7 at another copy. `--no-wait` gives it one try;
 * without it there are up to three, 2 and 10 minutes apart.
 */
import fs from 'node:fs';
import { checkSeries, recomputeSeries, SIMULATE as SERIES_SIMULATE } from './watchdog-series.mjs';
import { checkSite, SITE, SIMULATE as SITE_SIMULATE } from './watchdog-site.mjs';

const RPC = 'https://sepolia-rpc.giwa.io';
const simulate = process.argv.includes('--simulate') ? process.argv[process.argv.indexOf('--simulate') + 1] : null;
const site = process.argv.includes('--site') ? process.argv[process.argv.indexOf('--site') + 1] : SITE;
const lines = (p) => fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const problems = [];
const now = Date.now();
const H = 3600 * 1000;

// 1. record freshness
const records = lines('trackrecord/record-live.jsonl');
const last = records[records.length - 1];
const closeOfDay = Date.parse(last.date + 'T00:00:00Z') + 24 * H;
const ageH = (now - closeOfDay) / H;
if (ageH > 30 || simulate === 'stale') problems.push(`record stale: latest is ${last.date} (seq ${last.seq}), ${ageH.toFixed(1)}h after that day closed — the next record is overdue`);

// 2. anchor coverage
const anchors = lines('trackrecord/anchors-live.jsonl');
for (const r of records) {
  const a = anchors.find((x) => x.seq === r.seq);
  if (!a || !/^0x[0-9a-f]{64}$/i.test(a.txHash || '') || simulate === 'anchor') { problems.push(`record seq ${r.seq} (${r.date}) has no anchor txHash`); if (simulate === 'anchor') break; }
}

// 3. keeper liveness
const marks = lines('keeper/nav-marks.jsonl');
const lastMark = marks[marks.length - 1];
const markAgeH = (now - Date.parse(lastMark.postedAt)) / H;
if (markAgeH > 12 || simulate === 'keeper') problems.push(`keeper silent: last NAV mark ${lastMark.postedAt} (${markAgeH.toFixed(1)}h ago)`);

// 5. the paper, leverage and qVOL series (run sheet option 18 — "the job did not run at all")
let seriesSummary = [];
try {
  const s = checkSeries({ dir: 'trackrecord', now, simulate: SERIES_SIMULATE.includes(simulate) ? simulate : null });
  problems.push(...s.problems);
  seriesSummary = s.summary;
} catch (e) {
  problems.push(`could not check the paper, leverage and qVOL series: ${e.message}`);
}

// 6. the qVOL realized line recomputed by the public verifier (red team R47 F5)
try {
  const v = recomputeSeries({ dir: 'trackrecord' });
  problems.push(...v.problems);
  seriesSummary.push(...v.summary);
} catch (e) {
  problems.push(`could not run scripts/verify.mjs on the qVOL record: ${e.message}`);
}

// 4. gas on the anchoring account (read from the last anchor tx — nothing hardcoded)
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
try {
  const tx = await rpc('eth_getTransactionByHash', [anchors[anchors.length - 1].txHash]);
  const bal = Number(BigInt(await rpc('eth_getBalance', [tx.from, 'latest']))) / 1e18;
  if (bal < 0.001 || simulate === 'gas') problems.push(`anchoring account ${tx.from.slice(0, 10)}… holds ${bal.toFixed(6)} ETH — below the 0.001 floor`);
} catch (e) {
  problems.push(`could not read anchoring account balance: ${e.message}`);
}

console.log(`checked ${records.length} records, ${anchors.length} anchors, last mark ${lastMark.postedAt}`);
console.log(`series: ${seriesSummary.join(' · ')}`);
// printed before check 7 begins: the step's time limit, or a lack of memory, can end the run in the middle of it
if (problems.length) console.log(`checks 1 to 6: ${problems.length} problem(s)\n- ${problems.join('\n- ')}`);

// 7. the check the site gives its visitors (last, after the lines above: it may wait 12 minutes)
try {
  const w = await checkSite({ base: site, now, simulate: SITE_SIMULATE.includes(simulate) ? simulate : null, ...(process.argv.includes('--no-wait') ? { waitsMin: [] } : {}) });
  problems.push(...w.problems);
  console.log(`site: ${w.summary}`);
  for (const n of w.notes) console.log(`note: ${n}`);
} catch (e) {
  problems.push(`could not run the check the site gives its visitors: ${e.message}`);
}
if (problems.length) {
  console.log(`\nPROBLEMS (${problems.length})${simulate ? ' — simulated: ' + simulate : ''}`);
  for (const p of problems) console.log(`- ${p}`);
  process.exit(1);
}
console.log('all clear');
