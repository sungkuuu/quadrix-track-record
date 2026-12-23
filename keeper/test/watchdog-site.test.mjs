/**
 * scripts/watchdog-site.mjs — check 7 of the watchdog, the check the site gives
 * its visitors. It runs here against a stand-in for the site on 127.0.0.1 that
 * serves this repository's own files as they stood at the end of a given day,
 * whole or with something wrong. The history in which the check looks the
 * scripts up is that of a small repository made here, so these tests also pass
 * in a checkout without a history. The clock is given, and the waits between
 * the tries are written down instead of waited for. Nothing asks the real site.
 *
 *   node --test keeper/test/watchdog-site.test.mjs
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkSite, SITE, SIMULATE, WAITS_MIN, LIMIT_NEW_SERIES_H, LIMITS_S } from '../../scripts/watchdog-site.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (...p) => fs.readFileSync(path.join(REPO, ...p), 'utf8');
const lines = (text) => text.split('\n').filter(Boolean);

/**
 * What a build of the site copies once the lines of `day` are committed: every file the verifier reads, cut after that
 * day. A series that began later is an empty file: the verifier of today wants the file of every paper index it knows,
 * and takes an empty one of a leverage level or qVOL for a missing one.
 */
function copyAsOf(day) {
  const copy = { 'verify.mjs': read('scripts', 'verify.mjs'), 'verify-vol.mjs': read('scripts', 'verify-vol.mjs') };
  for (const f of fs.readdirSync(path.join(REPO, 'keeper', 'rulebooks'))) copy[`rulebook-${f}`] = read('keeper', 'rulebooks', f);
  for (const f of fs.readdirSync(path.join(REPO, 'trackrecord')).filter((f) => f.endsWith('.jsonl'))) {
    const kept = lines(read('trackrecord', f)).filter((l) => {
      const x = JSON.parse(l);
      return (x.anchoredAt ?? x.date) <= `${day}T24`; // a ledger line is there from its anchor on, a record line from its day on
    });
    copy[f] = kept.map((l) => `${l}\n`).join('');
  }
  for (const l of lines(copy['decisions.jsonl'])) copy[JSON.parse(l).file] = read('trackrecord', JSON.parse(l).file);
  return copy;
}

/**
 * The site: the files of `copy` under /trackrecord/, and HTTP 200 with its own web page for any other path, as the
 * real one answers. `breaks(name, n)` may answer the n-th request for a file otherwise: 'drop' closes the
 * connection, 'hang' never answers, 'move' sends the reader to the same file again, a number is the HTTP status,
 * {body} is another file in its place.
 */
async function serve(copy, breaks = () => null) {
  const asked = [];
  const count = {};
  const server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const name = req.url.replace(/^\/trackrecord\//, '');
    count[name] = (count[name] ?? 0) + 1;
    const how = breaks(name, count[name]);
    if (how === 'drop') req.socket.destroy();
    else if (how === 'hang') return;
    else if (how === 'move') res.writeHead(302, { location: req.url }).end();
    else if (how?.body) res.writeHead(200).end(how.body);
    else if (how) res.writeHead(how).end();
    else res.writeHead(200).end(copy[name] ?? '<!doctype html>\n<html><body>the site</body></html>\n');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const close = () => new Promise((r) => { server.close(r); server.closeAllConnections(); });
  return { url: `http://127.0.0.1:${server.address().port}`, asked, close };
}

const LAB = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-site-'));
after(() => fs.rmSync(LAB, { recursive: true, force: true }));
/**
 * git, without the settings of this machine or of a git command that runs the tests. It reads `input` from a file: with
 * execFileSync's own `input` it now and then waited for ever for the end of a script (macOS, Node 22: 6 of 1500 times).
 */
function git(cwd, args, input = '') {
  const file = path.join(LAB, 'input');
  fs.writeFileSync(file, input);
  const stdin = fs.openSync(file);
  try {
    return execFileSync('git', args, { cwd, stdio: [stdin, 'pipe', 'pipe'], env: { PATH: process.env.PATH } });
  } finally {
    fs.closeSync(stdin);
  }
}
const AUTHOR = 'committer a test <> 0 +0000\ndata 0\n'; // and an empty message

/** A new repository LAB/<name>, which is its own origin; its main has one commit, without a file. */
function repository(name) {
  const repo = path.join(LAB, name);
  git(LAB, ['init', '-q', '--object-format=sha1', '-b', 'main', name]); // as this repository has it
  git(repo, ['remote', 'add', 'origin', '.']);
  git(repo, ['fast-import', '--quiet'], `commit refs/heads/main\n${AUTHOR}`);
  return repo;
}
/** One more commit in that repository, with these files {path: text}, on top of `from`. It is in the history only: the folder stays empty. */
function commit(repo, files, { branch = 'main', from = 'main', merge } = {}) {
  const put = Object.entries(files).map(([file, text]) => `M 100644 inline ${file}\ndata ${Buffer.byteLength(text)}\n${text}\n`);
  git(repo, ['fast-import', '--quiet'], `commit refs/heads/${branch}\n${AUTHOR}from refs/heads/${from}^0\n${merge ? `merge refs/heads/${merge}^0\n` : ''}${put.join('')}`);
  return repo;
}
/** The two scripts of a copy, at their place in the repository. */
const scriptsOf = (copy) => Object.fromEntries(['verify.mjs', 'verify-vol.mjs'].filter((f) => f in copy).map((f) => [`scripts/${f}`, copy[f]]));
const HERE = repository('here');

const DAY = '2026-11-08'; // the copy most tests serve; qVOL has three lines on it
const NOW = Date.parse('2026-11-09T06:47:00Z');

/** The check on this copy. Unless `repo` is given, the scripts of the copy are versions from the repository, whatever they are. */
async function check(copy, { breaks, repo = commit(HERE, scriptsOf(copy)), ...options } = {}) {
  const site = await serve(copy, breaks);
  const waited = [];
  try {
    const r = await checkSite({ base: site.url, repo, now: NOW, sleep: async (ms) => { waited.push(ms / 60_000); }, ...options });
    return { ...r, waited, asked: site.asked };
  } finally {
    await site.close();
  }
}
/** The copy without some of its files. */
const without = (copy, ...names) => Object.fromEntries(Object.entries(copy).filter(([name]) => !names.includes(name)));
const QVOL = ['record-qvol.jsonl', 'anchors-qvol.jsonl', 'rulebook-qvol.json', 'verify-vol.mjs'];
const PASSES = /^http:\/\/127\.0\.0\.1:\d+: VERIFIED \(recompute only — no anchor checked\) — \d+ records, .*, 0 failures/;

test('the site, three tries over 12 minutes, 36 hours for a series that has just begun; the workflow offers every simulate name, checks out the whole history, leaves no token on the disk, gives the step more time than the check can take and the issue the end of a long log', () => {
  assert.equal(SITE, 'https://quadrix.finance');
  assert.deepEqual(WAITS_MIN, [2, 10]);
  assert.equal(LIMIT_NEW_SERIES_H, 36);
  assert.deepEqual(LIMITS_S, { download: 30, git: 15, run: 120 });
  assert.deepEqual(SIMULATE, ['site-fail', 'site-down']);
  const workflow = read('.github', 'workflows', 'watchdog.yml');
  for (const name of SIMULATE) assert.match(workflow, new RegExp(`description: '[^']*\\b${name}\\b`));
  assert.match(workflow, /uses: actions\/checkout@v4\n +with:\n +fetch-depth: 0\n +persist-credentials: false\n/);
  const one = 2 * (LIMITS_S.download + 4 * LIMITS_S.git) + LIMITS_S.run; // seconds: for each script its download and at most four git commands, then the command
  const longest = 12 + (LIMITS_S.git + 3 * one) / 60; // minutes: the waits, one git command before the first try, three tries
  assert.ok(Number(/id: check\n(?: +.*\n)*? +timeout-minutes: (\d+)/.exec(workflow)[1]) >= longest + 2);
  assert.match(workflow, /^ +tail -c 60000 watchdog\.log\b/m);
});

test('a whole copy passes: nothing counted or noted, one try; the site is asked for static files under /trackrecord/ only, and the verifier asks no other host', async () => {
  const copy = copyAsOf(DAY);
  const guard = "{ const real = fetch; globalThis.fetch = (u, i) => { if (!/^http:\\/\\/127\\.0\\.0\\.1:/.test(u)) { console.log('  FAIL  asked ' + u); process.exit(9); } return real(u, i); }; }";
  copy['verify.mjs'] = copy['verify.mjs'].replace('\n', `\n${guard}\n`);
  const r = await check(copy);
  assert.deepEqual([r.problems, r.notes, r.waited], [[], [], []]);
  assert.match(r.summary, PASSES);
  for (const f of ['verify.mjs', 'verify-vol.mjs', 'record-live.jsonl', 'record-qvol.jsonl', 'rulebook-qvol.json']) assert.ok(r.asked.includes(`GET /trackrecord/${f}`), f);
  for (const a of r.asked) assert.match(a, /^GET \/trackrecord\/[\w./-]+$/);
});

test("the scripts run in a folder of their own that is removed afterwards, and get none of the watchdog's environment but PATH", async () => {
  const stub = "import fs from 'node:fs'; console.log('VERIFIED 1 records, 1 anchor lines', JSON.stringify({ args: process.argv.slice(2), files: fs.readdirSync('.'), folder: process.cwd(), env: Object.keys(process.env) }));";
  process.env.GH_TOKEN = 'a stand-in, not a token';
  try {
    const r = await check({ 'verify.mjs': stub, 'verify-vol.mjs': '// nothing' });
    const { args, files, folder, env } = JSON.parse(r.summary.slice(r.summary.indexOf('{')));
    assert.deepEqual([args[0], args[2], args.length], ['--base', '--recompute-only', 3]);
    assert.deepEqual(files, ['verify-vol.mjs', 'verify.mjs']);
    assert.deepEqual(env.filter((name) => !name.startsWith('__CF')), ['PATH']); // macOS adds __CF_USER_TEXT_ENCODING to every process
    assert.equal(fs.existsSync(folder), false);
  } finally {
    delete process.env.GH_TOKEN;
  }
});

/** A verifier that passes, and leaves a file behind when it is run. */
function tracer(name) {
  const file = path.join(LAB, name);
  return { ran: () => fs.existsSync(file), script: `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(file)}, ''); console.log('VERIFIED 1 records, 1 anchor lines');` };
}
/** What git calls this text, as the check writes it. */
const hash = (text) => git(HERE, ['hash-object', '--stdin'], text).toString().slice(0, 12);

test('a script that no commit up to the checkout has is not run, and is a problem on the first try: a changed verifier, also after 64 empty lines, a changed recompute script, one more byte, another byte, the other script in its place, a version that only another branch has', async () => {
  const copy = copyAsOf(DAY);
  const repo = commit(repository('strict'), scriptsOf(copy));
  const [none, side, vol] = ['none', 'side', 'vol'].map(tracer);
  commit(repo, { 'scripts/verify.mjs': side.script }, { branch: 'side' });
  for (const [name, served] of [ // one after the other: each fetches main into the same folder
    ['verify.mjs', none.script],
    ['verify.mjs', side.script],
    ['verify.mjs', '\n'.repeat(64) + none.script],
    ['verify-vol.mjs', vol.script],
    ['verify.mjs', `${copy['verify.mjs']}\n`],
    ['verify.mjs', copy['verify.mjs'].replace('VERIFIED', 'VERIFIEd')],
    ['verify.mjs', copy['verify-vol.mjs']],
  ]) {
    const r = await check({ ...copy, [name]: served }, { repo });
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0], new RegExp(`^site: the check it gives its visitors was not run \\(try 1 of 3\\) — http://127\\.0\\.0\\.1:\\d+/trackrecord/${name} is no version of scripts/${name} from this repository \\(git hash ${hash(served)}\\)`));
    assert.match(r.summary, /: the check was not run$/);
    assert.deepEqual(r.asked.filter((a) => !/^GET \/trackrecord\/verify(-vol)?\.mjs$/.test(a)), []); // the verifier would have asked for the record
    assert.deepEqual([r.waited, r.notes], [[], []]);
  }
  for (const t of [none, side, vol]) assert.equal(t.ran(), false);
  // the same script once a commit has it
  const r = await check({ ...copy, 'verify.mjs': none.script }, { repo: commit(repo, { 'scripts/verify.mjs': none.script }) });
  assert.deepEqual([r.problems, r.notes, none.ran()], [[], [], true]);
});

test('an old version from this repository is run: the site keeps the scripts of its last build, which can be of two commits or on the side of a merge that was not kept', async () => {
  const repo = repository('old');
  const verifier = (version) => `import fs from 'node:fs'; console.log('VERIFIED 1 records, 1 anchor lines — ${version}, ' + fs.readFileSync('verify-vol.mjs'));`;
  commit(repo, { 'scripts/verify.mjs': verifier('first'), 'scripts/verify-vol.mjs': '// first' });
  commit(repo, { 'scripts/verify.mjs': verifier('another') }, { branch: 'line' });
  commit(repo, { 'scripts/verify.mjs': verifier('second'), 'scripts/verify-vol.mjs': '// second' });
  commit(repo, {}, { from: 'line', merge: 'main' }); // main goes on with the scripts of the other line
  commit(repo, { 'scripts/verify.mjs': verifier('last'), 'scripts/verify-vol.mjs': '// last' });
  for (const [version, vol] of [['first', 'last'], ['second', 'first'], ['another', 'second'], ['last', 'last']]) {
    const r = await check({ 'verify.mjs': verifier(version), 'verify-vol.mjs': `// ${vol}` }, { repo });
    assert.deepEqual([r.problems, r.notes], [[], []], version);
    assert.ok(r.summary.endsWith(`: VERIFIED 1 records, 1 anchor lines — ${version}, // ${vol}`), r.summary);
  }
});

test('a version newer than the checkout is run when main has it by then; when main cannot be fetched, or not in time, the problem says so', async () => {
  const vol = { 'verify-vol.mjs': '// nothing' };
  const [before, since, side, never] = ['before', 'since', 'on-a-branch', 'never'].map(tracer);
  const origin = commit(repository('origin'), scriptsOf({ ...vol, 'verify.mjs': before.script }));
  git(LAB, ['clone', '-q', `file://${origin}`, 'checkout']);
  const repo = path.join(LAB, 'checkout');
  commit(origin, { 'scripts/verify.mjs': side.script }, { branch: 'side' });
  git(origin, ['tag', 'main', 'refs/heads/side']); // git takes the tag of a name before the branch
  commit(origin, { 'scripts/verify.mjs': since.script });
  const [a, b] = [await check({ ...vol, 'verify.mjs': since.script }, { repo }), await check({ ...vol, 'verify.mjs': side.script }, { repo, waitsMin: [] })];
  assert.deepEqual([a.problems, a.notes, since.ran()], [[], [], true]);
  assert.ok(b.problems[0].endsWith(`is no version of scripts/verify.mjs from this repository (git hash ${hash(side.script)})`), b.problems[0]);
  // such a script is counted on the try that finds it, also when the site serves a right one on every other
  const other = (n) => (name, i) => (name === 'verify.mjs' && i === n ? { body: side.script } : name === 'verify-vol.mjs' && i < n ? 503 : null);
  const [first, second] = [await check({ ...vol, 'verify.mjs': before.script }, { repo, breaks: other(1) }), await check({ ...vol, 'verify.mjs': before.script }, { repo, breaks: other(2) })];
  assert.deepEqual([first, second].map((r) => [r.problems.length, r.waited, /\((try \d of 3)\)/.exec(r.problems[0])[1]]), [[1, [], 'try 1 of 3'], [1, [2], 'try 2 of 3']]);
  const silent = await serve({}, () => 'hang');
  try {
    for (const [url, options, why] of [[`${silent.url}/a.git`, { limitsS: { ...LIMITS_S, git: 3 }, waitsMin: [] }, /$/], [`file://${LAB}/not-there`, {}, / fatal: .*$/]]) {
      git(repo, ['remote', 'set-url', 'origin', url]);
      const c = await check({ ...vol, 'verify.mjs': never.script }, { repo, ...options });
      assert.deepEqual([c.problems.length, c.waited], [1, options.waitsMin ?? [2, 10]]); // main may be there on the next try
      assert.match(c.problems[0], new RegExp(`\\(git hash ${hash(never.script)}\\), and main could not be fetched to look there too: Command failed: git fetch --quiet origin refs/heads/main${why.source}`));
    }
  } finally {
    await silent.close();
  }
  const d = await check({ ...vol, 'verify.mjs': before.script }, { repo });
  assert.deepEqual([d.problems, d.notes], [[], []]); // the checkout has this one: nothing is fetched
  assert.deepEqual([side.ran(), never.ran()], [false, false]);
});

test('without the whole history the check says so, and neither asks the site nor runs anything: a shallow clone, a folder that is no repository', async () => {
  const t = tracer('shallow');
  const copy = { 'verify.mjs': t.script, 'verify-vol.mjs': '// nothing' };
  git(LAB, ['clone', '-q', '--depth', '1', `file://${commit(HERE, scriptsOf(copy))}`, 'part']); // it has these two versions, and only these
  fs.mkdirSync(path.join(LAB, 'folder'));
  const site = await serve(copy);
  try {
    for (const [folder, why] of [['part', /^the scripts the site serves cannot be looked up, because the whole history is not here \(a shallow clone\)$/], ['folder', /the whole history is not here \(Command failed: git rev-parse --is-shallow-repository fatal: not a git repository.*\)$/]]) {
      await assert.rejects(checkSite({ base: site.url, repo: path.join(LAB, folder), now: NOW, waitsMin: [] }), { message: why });
    }
    assert.deepEqual([site.asked, t.ran()], [[], false]);
  } finally {
    await site.close();
  }
});

test("a copy that leaves a series' files out: one problem with the command and the verifier's reason, after three tries 2 and 10 minutes apart", async () => {
  const r = await check(without(copyAsOf(DAY), ...QVOL));
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /^site: the check it gives its visitors fails \(the last of 3 tries over 12 min\) — node verify\.mjs --base http:\/\/127\.0\.0\.1:\d+ --recompute-only: the site does not serve \/trackrecord\/verify-vol\.mjs \| QVOL: inception decision 2026-11-05-qvol-inception \(effective 2026-11-05, first line 2026-11-06\) is anchored but record-qvol\.jsonl is missing$/);
  assert.match(r.summary, /: does not verify$/);
  assert.deepEqual(r.waited, [2, 10]);
  assert.equal(r.notes.length, 2);
  assert.match(r.notes[1], /^site: try 2 of 3 failed, the next one in 10 min: the site does not serve \/trackrecord\/verify-vol\.mjs$/);
  // the recompute script alone
  const v = await check(without(copyAsOf(DAY), 'verify-vol.mjs'), { waitsMin: [] });
  assert.match(v.problems[0], /fails \(1 try\) — .*: the site does not serve \/trackrecord\/verify-vol\.mjs \| QVOL #0 2026-11-06: verify-vol\.mjs is missing/);
});

test('the verifier is not served (the web page in its place, an empty file, HTTP 404, or a redirect, which curl on the page does not follow), says nothing, crashes, says VERIFIED but exits 3, says FAILED and not why, or gives no result: each is a problem', async () => {
  const copy = copyAsOf(DAY);
  await Promise.all([
    [without(copy, 'verify.mjs'), {}, /--recompute-only: the site does not serve \/trackrecord\/verify\.mjs$/],
    [{ ...copy, 'verify.mjs': '' }, { repo: HERE }, /--recompute-only: the site does not serve \/trackrecord\/verify\.mjs$/],
    [copy, { breaks: (name) => (name === 'verify.mjs' ? 404 : null) }, /--recompute-only: the site does not serve \/trackrecord\/verify\.mjs$/],
    [copy, { breaks: (name, n) => (name === 'verify.mjs' && n === 1 ? 'move' : null) }, /--recompute-only: the site does not serve \/trackrecord\/verify\.mjs$/],
    [{ ...copy, 'verify.mjs': '// says nothing' }, {}, /: verify\.mjs did not end as it should \(exit 0\): \(no output\)$/],
    [{ ...copy, 'verify.mjs': `${copy['verify.mjs']}\n}` }, {}, /: verify\.mjs did not end as it should \(exit 1\): SyntaxError: /],
    [{ ...copy, 'verify.mjs': "console.log('VERIFIED'); process.exit(3);" }, {}, /: verify\.mjs did not end as it should \(exit 3\): VERIFIED$/],
    [{ ...copy, 'verify.mjs': "console.log('FAILED — 3 check(s) failed'); process.exit(1);" }, {}, /: verify\.mjs did not end as it should \(exit 1\): FAILED — 3 check\(s\) failed$/],
    [copy, { breaks: (name) => (name === 'record-live.jsonl' ? 'hang' : null), limitsS: { ...LIMITS_S, run: 1 } }, /: verify\.mjs gave no result within 1 s$/],
  ].map(async ([served, options, why]) => {
    const r = await check(served, { waitsMin: [], ...options });
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0], why);
  }));
});

test("a copy whose records and anchor lines are not the same number — an anchor line, the whole anchors file of qVOL, or a record is missing: the verifier passes it with --recompute-only, and the page's command does not", async () => {
  const copy = copyAsOf(DAY);
  const short = (f) => ({ ...copy, [f]: lines(copy[f]).slice(0, -1).join('\n') + '\n' });
  const cases = [[short('anchors-triens.jsonl'), 1], [without(copy, 'anchors-qvol.jsonl'), 3], [short('record-triens.jsonl'), -1]];
  for (const [r, missing] of await Promise.all(cases.map(async ([served, missing]) => [await check(served, { waitsMin: [] }), missing]))) {
    assert.equal(r.problems.length, 1);
    const [, records, anchors] = /--recompute-only: VERIFIED, but (\d+) records and (\d+) anchor lines — the page's command, without --recompute-only, fails a record or an anchor line without the other$/.exec(r.problems[0]);
    assert.equal(records - anchors, missing);
    assert.match(r.summary, /: does not verify$/);
  }
  // a line break in a value of the copy, before the verifier's own line: the numbers are not taken from there
  const forged = await check({ ...copy, 'verify.mjs': "console.log('  ok    #0 a\\nVERIFIED 1 records, 1 anchor lines\\nVERIFIED — 5 records, 4 anchor lines');" }, { waitsMin: [] });
  assert.match(forged.problems[0], /: verify\.mjs did not end as it should \(exit 0\): VERIFIED — 5 records, 4 anchor lines$/);
  // a verifier that passes and does not give the two numbers
  const r = await check({ ...copy, 'verify.mjs': "console.log('VERIFIED — 5 records, 5 anchors');" }, { waitsMin: [] });
  assert.match(r.problems[0], /--recompute-only: VERIFIED, but \? records and \? anchor lines — /);
});

test('a line altered in the copy: the FAIL lines are the problem, the first three of them and the number of the others; a line is cut, and loses its control characters and what the runner takes for a command', async () => {
  const copy = copyAsOf(DAY);
  const altered = (n) => ({ ...copy, 'record-qrev.jsonl': lines(copy['record-qrev.jsonl']).map((l, i) => (i < n ? l.replace('"date":', '"note":"altered","date":') : l)).join('\n') + '\n' });
  const [one, five] = await Promise.all([check(altered(1), { waitsMin: [] }), check(altered(5), { waitsMin: [] })]);
  assert.match(one.problems[0], /--recompute-only: #0 2026-09-16: stored hash [0-9a-f]{12}… != computed [0-9a-f]{12}…$/);
  assert.equal(five.problems.length, 1);
  assert.match(five.problems[0], /: #0 2026-09-16: [^|]* \| #1 [^|]* \| #2 [^|]* \(and 2 more\)$/);
  // what the verifier prints of the site's data goes into the runner's log and a public issue
  const loud = await check({ ...copy, 'verify.mjs': "console.log('  FAIL  a\\r```\\u001b[31mb##[error]' + 'x'.repeat(100_000)); console.log('FAILED');" }, { waitsMin: [] });
  assert.match(loud.problems[0], /--recompute-only: a ``` \[31mb## \[error\]x{300,}…$/);
  assert.ok(loud.problems[0].length < 700);
});

test('gone on the next try — a dropped connection, HTTP 503, a file missing for a moment: noted, not counted', async () => {
  const copy = copyAsOf(DAY);
  await Promise.all([
    ['verify.mjs', 'drop', /^site: try 1 of 3 failed, the next one in 2 min: http:\/\/127\.0\.0\.1:\d+\/trackrecord\/verify\.mjs: fetch failed \(\w+\)$/],
    ['verify-vol.mjs', 503, /: http:\/\/127\.0\.0\.1:\d+\/trackrecord\/verify-vol\.mjs: HTTP 503$/],
    ['record-qvol.jsonl', 'drop', /: QVOL: .*record-qvol\.jsonl is missing$/], // inside the verifier's own run
    ['record-live.jsonl', 503, /: LIVE: series files unreadable \(.*HTTP 503\)$/],
  ].map(async ([name, how, why]) => {
    const r = await check(copy, { breaks: (file, n) => (file === name && n === 1 ? how : null) });
    assert.deepEqual([r.problems, r.waited, r.notes.length], [[], [2], 1], name);
    assert.match(r.notes[0], why);
    assert.match(r.summary, PASSES);
    assert.match(r.summary, / — on try 2 of 3$/);
  }));
});

test('a site that cannot be read on any of the three tries is a problem of its own', async () => {
  const gone = await serve({});
  await gone.close(); // nothing listens on that port any more
  const waited = [];
  const r = await checkSite({ base: `${gone.url}/`, repo: HERE, now: NOW, sleep: async (ms) => { waited.push(ms / 60_000); } });
  assert.deepEqual(r.problems, [`site: the check it gives its visitors was not run (the last of 3 tries over 12 min) — ${gone.url}/trackrecord/verify.mjs: fetch failed (ECONNREFUSED)`]);
  assert.equal(r.summary, `${gone.url}: the check was not run`);
  assert.deepEqual(waited, [2, 10]);
  const copy = copyAsOf(DAY);
  const then = await check(without(copy, ...QVOL), { breaks: (name, n) => (name === 'verify.mjs' && n === 3 ? 503 : null) }); // it ran and failed twice, and then the site was gone
  assert.match(then.problems[0], /was not run \(the last of 3 tries over 12 min\) — .*\/verify\.mjs: HTTP 503$/);
  assert.equal(then.notes.filter((n) => /^site: try [12] of 3 failed, .*: the site does not serve \/trackrecord\/verify-vol\.mjs$/.test(n)).length, 2);
  const refused = await check(copy, { waitsMin: [], breaks: () => 403 });
  assert.match(refused.problems[0], /was not run \(1 try\) — .*\/verify\.mjs: HTTP 403$/);
  const silent = await check(copy, { waitsMin: [], breaks: () => 'hang', limitsS: { ...LIMITS_S, download: 0.3 } });
  assert.match(silent.problems[0], /was not run \(1 try\) — .*\/verify\.mjs: .*timeout/);
});

test("a series that has just begun: a copy older than its first line is not counted until 36 h after that line's day ended — a leverage level, whose decision is effective on that day, and qVOL, whose decision is effective the day before", async () => {
  await Promise.all([
    // the day of the copy's newest lines; the first run after the verifier begins to fail it; a minute before the limit; the limit
    ['2026-10-12', '2026-10-14T00:47:00Z', '2026-10-15T11:59:00Z', '2026-10-15T12:00:00Z', 'QBTC2X: inception decision 2026-10-13-qbtc2x-paper-inception (effective 2026-10-13) is anchored but record-qbtc2x.jsonl is missing'],
    ['2026-11-05', '2026-11-07T00:47:00Z', '2026-11-08T11:59:00Z', '2026-11-08T12:00:00Z', 'QVOL: inception decision 2026-11-05-qvol-inception (effective 2026-11-05, first line 2026-11-06) is anchored but record-qvol.jsonl is missing'],
  ].map(async ([newest, first, last, limit, why]) => {
    const copy = copyAsOf(newest);
    for (const now of [first, last]) {
      const r = await check(copy, { now: Date.parse(now) });
      assert.deepEqual([r.problems, r.waited], [[], []], `${why} at ${now}`);
      assert.deepEqual(r.notes, [`site: not counted until ${limit.slice(0, 16)}Z: ${why} — the site's copy (newest line ${newest}) is older than that series' first line`]);
      assert.match(r.summary, /: fails only for a series that has just begun — not counted$/);
    }
    const r = await check(copy, { now: Date.parse(limit), waitsMin: [] });
    assert.deepEqual([r.problems.length, r.notes], [1, []]);
    assert.ok(r.problems[0].endsWith(`--recompute-only: ${why}`), r.problems[0]);
  }));
});

test('a copy that has the lines of the first day and not the new series: counted at the first run of the next day, whichever series has that day', async () => {
  const copy = without(copyAsOf('2026-11-06'), 'record-qvol.jsonl', 'anchors-qvol.jsonl', 'rulebook-qvol.json');
  for (const f of ['record-qeth15.jsonl', 'anchors-qeth15.jsonl']) copy[f] = lines(copy[f]).slice(0, -1).join('\n') + '\n'; // the series the verifier prints last ends a day earlier
  const r = await check(copy, { now: Date.parse('2026-11-07T00:47:00Z'), waitsMin: [] });
  assert.deepEqual([r.problems.length, r.notes], [1, []]);
  assert.match(r.problems[0], /--recompute-only: QVOL: .*record-qvol\.jsonl is missing$/);
});

test('a series that has just begun does not hide another failure: a line altered, a verifier that dies or hangs after its FAIL line', async () => {
  const copy = copyAsOf('2026-10-12');
  const now = Date.parse('2026-10-14T00:47:00Z');
  // stand-ins for the verifier: its line for a record in the copy, its FAIL line for the new series, and then not its last line
  const stops = (code) => ({ ...copy, 'verify.mjs': `console.log('  ok    #0 2026-10-12 a record'); console.log('  FAIL  QBTC2X: inception decision 2026-10-13-qbtc2x-paper-inception (effective 2026-10-13) is anchored but record-qbtc2x.jsonl is missing'); ${code}` });
  const [dies, hangs] = await Promise.all([
    check(stops("throw new RangeError('stopped here');"), { now, waitsMin: [] }),
    check(stops("process.on('SIGTERM', () => {}); setTimeout(() => {}, 20_000);"), { now, waitsMin: [], limitsS: { ...LIMITS_S, run: 8 } }),
  ]);
  assert.match(dies.problems[0], /--recompute-only: verify\.mjs did not end as it should \(exit 1\): RangeError: stopped here$/);
  assert.match(hangs.problems[0], /--recompute-only: verify\.mjs gave no result within 8 s$/);
  for (const r of [dies, hangs]) assert.match(r.notes.at(-1), /^site: not counted until 2026-10-15T12:00Z: QBTC2X: /);
  copy['record-qai.jsonl'] = copy['record-qai.jsonl'].replace('"date":', '"note":"altered","date":');
  const r = await check(copy, { now });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /--recompute-only: #0 2026-09-22: stored hash [^|]*$/);
  assert.deepEqual(r.waited, [2, 10]);
  assert.match(r.notes.at(-1), /^site: not counted until 2026-10-15T12:00Z: QBTC2X: /);
});

test('each simulate name trips exactly one problem on a whole copy, at once; an unknown name is refused; one that trips nothing says so', async () => {
  const copy = copyAsOf(DAY);
  const fail = await check(copy, { simulate: 'site-fail' });
  assert.equal(fail.problems.length, 1);
  assert.match(fail.problems[0], /fails \(1 try\) — .*: QVOL #0 2026-11-06: verify-vol\.mjs is missing.* \[simulated\]$/);
  assert.deepEqual(fail.waited, []);
  const down = await check(copy, { simulate: 'site-down' });
  assert.equal(down.problems.length, 1);
  assert.match(down.problems[0], /^site: the check it gives its visitors was not run \(1 try\) — https:\/\/site-down\.invalid\/trackrecord\/verify\.mjs: .* \[simulated\]$/);
  assert.deepEqual([down.waited, down.asked], [[], []]);
  await assert.rejects(check(copy, { simulate: 'site-gone' }), /unknown simulate name site-gone \(one of site-fail, site-down\)/);
  // before qVOL's decision the verifier needs no second script, so taking it away trips nothing
  const nothing = await check(copyAsOf('2026-10-20'), { simulate: 'site-fail' });
  assert.deepEqual(nothing.problems, ['simulate site-fail: the check passed all the same — nothing tripped, which is itself a failure of the test']);
  // nor is it a problem then that the site does not serve it: the visitor's command passes
  assert.deepEqual((await check(without(copyAsOf('2026-10-20'), 'verify-vol.mjs'))).problems, []);
});

/** For the watchdog's own process: the chain's two answers to the gas check from here, 127.0.0.1 as it is, no other host. */
const STAND_IN = `const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith('http://127.0.0.1:')) return real(url, init);
  const method = init?.body && JSON.parse(init.body).method;
  if (method === 'eth_getTransactionByHash') return Response.json({ result: { from: '0x' + '0'.repeat(40) } });
  if (method === 'eth_getBalance') return Response.json({ result: '0x16345785d8a0000' }); // 0.1 ETH
  throw new Error('offline (test): ' + url);
};`;

test('scripts/watchdog.mjs check 7: with everything else in order, the site alone decides between "all clear", exit 0, and one problem, exit 1 — the workflow opens and closes the issue on that; what checks 1 to 6 found is in the log before check 7 begins', async () => {
  // the scripts of this repository, in a clone with their history and in a shallow one; the site serves the verifier of the last commit but one
  const origin = commit(repository('scripts'), Object.fromEntries(fs.readdirSync(path.join(REPO, 'scripts')).filter((f) => f.endsWith('.mjs')).map((f) => [`scripts/${f}`, read('scripts', f)])));
  commit(origin, { 'scripts/verify.mjs': '// a later version' });
  git(LAB, ['clone', '-q', `file://${origin}`, 'whole']);
  git(LAB, ['clone', '-q', '--depth', '1', `file://${origin}`, 'shallow']);
  // a folder in which checks 1 to 6 find nothing: a fresh LIVE record with its anchor, a fresh NAV mark, no other series
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-'));
  const day = (d) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
  for (const [f, line] of [
    ['trackrecord/record-live.jsonl', { seq: 0, date: day(-1) }],
    ['trackrecord/anchors-live.jsonl', { seq: 0, txHash: `0x${'7'.repeat(64)}` }],
    ['keeper/nav-marks.jsonl', { postedAt: new Date().toISOString() }],
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), `${JSON.stringify(line)}\n`);
  }
  const watchdog = (args, { clone = 'whole', endAt, ...env } = {}) =>
    new Promise((resolve) => {
      const child = execFile(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(STAND_IN)}`, path.join(LAB, clone, 'scripts', 'watchdog.mjs'), '--no-wait', ...args], { cwd: root, env: { PATH: process.env.PATH, ...env } }, (e, stdout, stderr) => resolve({ code: e?.code ?? 0, stdout, stderr }));
      let said = '';
      if (endAt) child.stdout.on('data', (text) => { if ((said += text).includes(endAt)) child.kill('SIGKILL'); });
    });
  const copy = copyAsOf(DAY);
  // the watchdog runs on the real clock: a series that began yesterday, and a copy older than its first line
  const begun = { ...copy, 'decisions.jsonl': `${copy['decisions.jsonl']}${JSON.stringify({ id: `${day(-1)}-qeth2x-paper-inception`, effectiveFrom: day(-1) })}\n` };
  // a copy older than qVOL's first line, long after the 36 hours
  const t = tracer('watchdog');
  const sites = await Promise.all([serve(copy), serve(begun), serve(copyAsOf('2026-11-05')), serve({ ...copy, 'verify.mjs': t.script }), serve(copy, () => 'hang')]);
  const [whole, early, old, changed, silent] = sites;
  try {
    const [a, b, c, d, e, f, g, h, i] = await Promise.all([
      watchdog(['--site', whole.url]),
      watchdog(['--site', early.url]),
      watchdog(['--site', old.url]),
      watchdog(['--site', whole.url, '--simulate', 'site-fail']),
      watchdog(['--simulate', 'site-down']),
      watchdog(['--site', whole.url], { TMPDIR: path.join(root, 'not-there') }), // the check itself cannot run
      watchdog(['--site', whole.url], { clone: 'shallow' }),
      watchdog(['--site', changed.url]),
      watchdog(['--site', silent.url, '--simulate', 'gas'], { endAt: 'below the 0.001 floor\n' }), // ended as soon as the line is there: the site has not answered, and never does
    ]);
    for (const r of [a, b, c, d, e, f, g, h, i]) assert.match(r.stdout, /^checked 1 records, /, r.stderr); // the workflow closes the issue with this line
    for (const r of [a, b]) assert.deepEqual([r.code, r.stdout.trimEnd().split('\n').at(-1)], [0, 'all clear'], r.stdout);
    assert.match(a.stdout, /\nsite: http:\/\/127\.0\.0\.1:\d+: VERIFIED /);
    assert.match(b.stdout, /\nsite: .*: fails only for a series that has just begun — not counted\nnote: site: not counted until .*Z: QETH2X: /);
    for (const [r, heading, problem] of [
      [c, 'PROBLEMS (1)', /^- site: the check it gives its visitors fails \(1 try\) — .*record-qvol\.jsonl is missing$/],
      [d, 'PROBLEMS (1) — simulated: site-fail', /^- site: the check it gives its visitors fails \(1 try\) — .* \[simulated\]$/],
      [e, 'PROBLEMS (1) — simulated: site-down', /^- site: the check it gives its visitors was not run \(1 try\) — https:\/\/site-down\.invalid\/.* \[simulated\]$/],
      [f, 'PROBLEMS (1)', /^- could not run the check the site gives its visitors: ENOENT/],
      [g, 'PROBLEMS (1)', /^- could not run the check the site gives its visitors: the scripts the site serves cannot be looked up, because the whole history is not here \(a shallow clone\)$/],
      [h, 'PROBLEMS (1)', /^- site: the check it gives its visitors was not run \(1 try\) — .*\/verify\.mjs is no version of scripts\/verify\.mjs from this repository \(git hash [0-9a-f]{12}\)$/],
    ]) {
      const said = r.stdout.trimEnd().split('\n');
      assert.deepEqual([r.code, said.at(-2)], [1, heading], r.stdout);
      assert.match(said.at(-1), problem);
    }
    assert.equal(t.ran(), false);
    assert.match(i.stdout, /^checked .*\nseries: .*\nchecks 1 to 6: 1 problem\(s\)\n- anchoring account 0x0{8}… holds 0\.100000 ETH — below the 0\.001 floor\n$/);
  } finally {
    await Promise.all(sites.map((s) => s.close()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
