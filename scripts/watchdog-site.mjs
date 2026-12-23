/**
 * Check 7 of scripts/watchdog.mjs: the check the site gives its visitors.
 *
 * https://quadrix.finance/record prints a command that downloads the verifier
 * from the site and runs it on the site's copy of this record. The site's build
 * makes that copy from a fixed list of files. None of checks 1 to 6 looks at
 * the site, so they cannot see a copy that is wrong while every file here is
 * right: a new series that is not on that list fails the visitor's command and
 * trips none of them.
 *
 * So this does what a visitor does. It downloads the two scripts the site
 * serves, puts them in a new empty folder and runs there
 *
 *   node verify.mjs --base https://quadrix.finance --recompute-only
 *
 * When that does not exit 0 with VERIFIED, the verifier's first FAIL lines are
 * a problem. The page prints the command without --recompute-only. That one
 * reads the chain too, and it fails a record without an anchor line and an
 * anchor line without a record. So the two numbers must be the same here.
 *
 * Nothing that only the site has is run. This job may open and close issues,
 * and a script that runs in it could keep the other six checks from being
 * reported. So a script is run only when a commit of this repository has the
 * same bytes at scripts/<name>, and what is run is that commit's copy. An old
 * version will do, because the site keeps the version of its last build. The
 * commits are HEAD and all before it; when none of them has the script, main is
 * fetched, which can be newer than this checkout. A script that main does not
 * have either is not run, and that is a problem at once, whatever a later try
 * would give: a visitor may have run it. When main cannot be fetched, the try
 * has failed like one that cannot read the site. A checkout without the whole
 * history cannot tell, and that is a problem too.
 *
 * Only static files under /trackrecord/ are read, and nothing asks /api/:
 * --recompute-only leaves out every chain read. The verifier knows it since
 * 2026-10-07. A version older than that reads the chain, for 2 minutes at most,
 * and is always a problem: it does not print the number of anchor lines.
 *
 * Two kinds of failure are written in the log and not counted:
 *
 *   gone on a later try — a failed try is repeated after 2 minutes, and once
 *     more after another 10. A dropped connection, or a deployment of the site
 *     between two reads, is over by then. When the third try fails too, it is a
 *     problem — also when it could not read the site at all: a check that sees
 *     nothing must not pass for one that is clear.
 *   a series that has just begun, a leverage level or qVOL — from the day after
 *     its first line the verifier fails a copy that has the inception decision
 *     and not the record. The site's daily build renews the copy, so for some
 *     hours the copy can be older than that line. This is not counted while the
 *     copy's newest line is dated before the new series' first day, and for at
 *     most 36 hours from the midnight (UTC) that ended that day (a monitoring
 *     threshold, not a rule parameter: for each of the 100 midnights to
 *     2026-12-23, the first scheduled build to succeed after it did so within
 *     34.2 hours).
 *     The paper series' lines of one day are committed together. So a copy that
 *     has lines of that day and not the new series is counted from the start:
 *     as a rule it has left the series out. It can also be older than a
 *     postponement of the opening, or than a first line written later than the
 *     others; the site's next build ends that.
 *
 * What it does not see: what --recompute-only leaves out, which is the anchor
 * lines (they are counted, not compared with the records), qX20's closes, and
 * the decisions (only the documents that a recomputed series names are hashed);
 * so also a record whose lines were changed and hashed again (only the values of
 * the leverage levels and of qVOL are recomputed); a missing anchor line while a
 * new series is not counted; a copy that is old but whole; an old version of the
 * verifier that checks less than the one here; a site that gives this check
 * other files than its visitors; the text and the command on the page itself.
 *
 * `simulate` trips it on purpose so the alert path can be tested: site-fail
 * takes verify-vol.mjs away before the run, site-down asks a host that does not
 * exist. Tests: keeper/test/watchdog-site.test.mjs.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const SITE = 'https://quadrix.finance';
export const WAITS_MIN = [2, 10]; // minutes between the tries
export const LIMIT_NEW_SERIES_H = 36; // hours after a new series' first day ended
export const SIMULATE = ['site-fail', 'site-down'];
export const LIMITS_S = { download: 30, git: 15, run: 120 }; // one script; one git command; the command (32 reads, 10 s on 2026-12-23)
const SCRIPTS = ['verify.mjs', 'verify-vol.mjs']; // the first runs the second, from its own folder, to recompute qVOL
const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const H = 3600 * 1000;
const run = promisify(execFile);
const command = (site) => ['verify.mjs', '--base', site, '--recompute-only'];
/** A line of a program's output as it may go into the runner's log and a public issue: without control characters, without "##[", which the runner takes for a command wherever it stands, and cut. */
const clean = (l) => {
  const s = l.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replaceAll('##[', '## [').trim();
  return s.length > 400 ? `${s.slice(0, 400)}…` : s;
};

/** One script as the site serves it: {body}, {body: null} when the site does not have it, {down} when it cannot be read. */
async function download(url, limitS) {
  let res, body;
  try {
    // the curl command on the page does not follow a redirect either
    res = await fetch(url, { signal: AbortSignal.timeout(limitS * 1000), redirect: 'manual' });
    body = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    return { down: `${url}: ${e.message}${e.cause?.code ? ` (${e.cause.code})` : ''}` };
  }
  if (res.status === 404 || (res.status >= 300 && res.status < 400)) return { body: null };
  if (!res.ok) return { down: `${url}: HTTP ${res.status}` };
  // for a path it does not have, the site answers HTTP 200 with its own web page; a script never begins with a tag, and is never empty
  return { body: !body.length || body.toString('utf8', 0, 64).trimStart().startsWith('<') ? null : body };
}

/** What a git command prints in the repository at `repo`, as bytes. */
const git = async (repo, limitS, ...args) => (await run('git', args, { cwd: repo, encoding: 'buffer', timeout: limitS * 1000 })).stdout;

/** Throws where the history cannot tell which scripts are this repository's: the check must neither pass nor blame the site for that. */
async function needWholeHistory(repo, limitS) {
  const why = await git(repo, limitS, 'rev-parse', '--is-shallow-repository').then(
    (out) => (out.toString().trim() === 'false' ? null : 'a shallow clone'),
    (e) => clean(e.message)
  );
  if (why) throw new Error(`the scripts the site serves cannot be looked up, because the whole history is not here (${why})`);
}

/**
 * Looks in the history of the repository at `repo` for a script that the site serves.
 * @returns {Promise<{own?: Buffer, why?: string, foreign?: boolean}>} own = the same bytes, read from a commit that has them;
 *   why = no commit has them; foreign = main was looked at too, so no later try can find one
 */
async function lookUp(repo, limitS, name, served) {
  const file = `scripts/${name}`;
  const hash = crypto.createHash('sha1').update(`blob ${served.length}\0`).update(served).digest('hex'); // git's name for these bytes
  const why = `is no version of ${file} from this repository (git hash ${hash.slice(0, 12)})`;
  const upTo = async (commit) => {
    // every version in that commit and those before it; a line is "<hash> <path>"
    const versions = await git(repo, limitS, 'rev-list', '--objects', '--full-history', commit, '--', file);
    return versions.toString().split('\n').includes(`${hash} ${file}`) ? git(repo, limitS, 'cat-file', 'blob', hash) : null;
  };
  let own = await upTo('HEAD');
  if (!own) {
    try {
      await git(repo, limitS, 'fetch', '--quiet', 'origin', 'refs/heads/main');
    } catch (e) {
      return { why: `${why}, and main could not be fetched to look there too: ${clean(e.message)}` };
    }
    own = await upTo('FETCH_HEAD');
  }
  return own ? { own } : { why, foreign: true };
}

/**
 * One visit: a new empty folder, the two scripts, the command.
 * @returns {Promise<{verified?: string, notRun?: string, foreign?: boolean, fails: string[], newest?: string|null}>}
 *   verified = the verifier's VERIFIED line; notRun = why the command was not run: a script could not be read, or is not this repository's;
 *   foreign = it is not, and main was looked at too; fails = why the check fails;
 *   newest = the date of the newest line in the site's copy, null when none was read
 */
async function visit(site, { repo, without, limitsS }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'site-check-')));
  try {
    const fails = [];
    for (const name of SCRIPTS) {
      const url = `${site}/trackrecord/${name}`;
      const { body, down } = await download(url, limitsS.download);
      if (down) return { notRun: down, fails: [] };
      if (body === null) {
        fails.push(`the site does not serve /trackrecord/${name}`);
        continue;
      }
      const { own, why, foreign } = await lookUp(repo, limitsS.git, name, body);
      if (!own) return { notRun: `${url} ${why}`, foreign, fails: [] };
      if (name !== without) fs.writeFileSync(path.join(dir, name), own);
    }
    if (!fs.existsSync(path.join(dir, 'verify.mjs'))) return { fails, newest: null };
    // SIGKILL: a script that ignores the usual signal cannot hold up the watchdog
    const r = await run(process.execPath, command(site), { cwd: dir, env: { PATH: process.env.PATH ?? '' }, timeout: limitsS.run * 1000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 }).then(
      (x) => ({ ...x, code: 0 }),
      (e) => e
    );
    const lines = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.replaceAll(dir + path.sep, '').split('\n').map(clean).filter(Boolean);
    const [verified, another] = lines.filter((l) => l.startsWith('VERIFIED')); // the verifier prints one; a line break in a value of the copy can add one with other numbers
    if (r.code === 0 && verified && !another) {
      const [, records, anchors] = /(\d+) records, (\d+) anchor lines/.exec(verified) ?? [];
      if (records && records === anchors) return { verified, fails: [] };
      return { fails: [`VERIFIED, but ${records ?? '?'} records and ${anchors ?? '?'} anchor lines — the page's command, without --recompute-only, fails a record or an anchor line without the other`], newest: null };
    }
    fails.push(...lines.filter((l) => /^FAIL\s/.test(l)).map((l) => l.replace(/^FAIL\s+/, '')));
    if (r.killed) fails.push(`verify.mjs gave no result within ${limitsS.run} s`);
    else if (!fails.length || !lines.some((l) => l.startsWith('FAILED'))) {
      // no FAIL line, or not its last line: a crash, also one after a FAIL line; two VERIFIED lines; words that are not known here
      fails.push(`verify.mjs did not end as it should (exit ${r.code ?? r.signal}): ${lines.find((l) => /^\w*Error\b/.test(l)) ?? lines.at(-1) ?? '(no output)'}`);
    }
    // the verifier prints a line per record: "  ok    #<seq> <date> …"
    const dates = lines.map((l) => /^ok\s+#\d+ (\d{4}-\d{2}-\d{2}) /.exec(l)?.[1]).filter(Boolean);
    return { fails, newest: dates.sort().at(-1) ?? null };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The verifier's FAIL line for a series whose decision is in the copy and whose record is not: effective day, day of the first line when it is another. */
const NO_RECORD = /: inception decision \S+ \(effective (\d{4}-\d{2}-\d{2})(?:, first line (\d{4}-\d{2}-\d{2}))?\) is anchored but \S+ is missing$/;

/** Until when a failure is not counted because the copy is older than a new series' first line; null when it counts. */
function notCountedUntil(fail, newest, now) {
  const m = NO_RECORD.exec(fail);
  if (!m || !newest) return null;
  const firstDay = m[2] ?? m[1];
  const until = Date.parse(`${firstDay}T00:00:00Z`) + (24 + LIMIT_NEW_SERIES_H) * H;
  return newest < firstDay && now < until ? `${new Date(until).toISOString().slice(0, 16)}Z` : null;
}

/**
 * @param {{base?: string, repo?: string, now?: number, simulate?: string|null, waitsMin?: number[], limitsS?: {download: number, git: number, run: number}, sleep?: (ms: number) => Promise<void>}} o
 *   base = the site; repo = the repository whose versions of the scripts are run; now = milliseconds since the epoch;
 *   waitsMin = minutes between the tries; limitsS = seconds before a download, a git command or the command is given up
 * @returns {Promise<{problems: string[], notes: string[], summary: string}>}
 */
export async function checkSite({ base = SITE, repo = REPO, now = Date.now(), simulate = null, waitsMin = WAITS_MIN, limitsS = LIMITS_S, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (simulate !== null && !SIMULATE.includes(simulate)) throw new Error(`unknown simulate name ${simulate} (one of ${SIMULATE.join(', ')})`);
  await needWholeHistory(repo, limitsS.git);
  const site = simulate === 'site-down' ? 'https://site-down.invalid' : base.replace(/\/+$/, '');
  const waits = simulate === null ? waitsMin : []; // a simulated failure is there on every try
  const tries = waits.length + 1;
  const tag = simulate === null ? '' : ' [simulated]';
  const notes = [];
  for (let k = 1; ; k++) {
    const { verified, notRun, foreign, fails, newest } = await visit(site, { repo, without: simulate === 'site-fail' ? 'verify-vol.mjs' : null, limitsS });
    const until = (f) => notCountedUntil(f, newest, now);
    const counted = fails.filter((f) => !until(f));
    if ((notRun || counted.length) && !foreign && k < tries) {
      notes.push(`site: try ${k} of ${tries} failed, the next one in ${waits[k - 1]} min: ${notRun ?? counted[0]}`);
      await sleep(waits[k - 1] * 60_000);
      continue;
    }
    const span = k < tries ? `try ${k} of ${tries}` : tries === 1 ? '1 try' : `the last of ${tries} tries over ${waits.reduce((a, b) => a + b, 0)} min`;
    if (notRun) return { problems: [`site: the check it gives its visitors was not run (${span}) — ${notRun}${tag}`], notes, summary: `${site}: the check was not run` };
    for (const f of fails) if (until(f)) notes.push(`site: not counted until ${until(f)}: ${f} — the site's copy (newest line ${newest}) is older than that series' first line`);
    if (counted.length) {
      const why = `${counted.slice(0, 3).join(' | ')}${counted.length > 3 ? ` (and ${counted.length - 3} more)` : ''}`;
      return { problems: [`site: the check it gives its visitors fails (${span}) — node ${command(site).join(' ')}: ${why}${tag}`], notes, summary: `${site}: does not verify` };
    }
    return {
      problems: simulate === null ? [] : [`simulate ${simulate}: the check passed all the same — nothing tripped, which is itself a failure of the test`],
      notes,
      summary: verified ? `${site}: ${verified}${k > 1 ? ` — on try ${k} of ${tries}` : ''}` : `${site}: fails only for a series that has just begun — not counted`,
    };
  }
}
