/**
 * A private copy of keeper/ for the deploy-mark-vault tests. The tool resolves everything from its own
 * directory and, on a local RPC, writes keeper/dryrun/mark-vaults.jsonl and keeper/dryrun/leverage-vaults.json.
 * When the three deploy-mark-vault test files ran against the real keeper/ they shared those two files:
 * `node --test` runs files in parallel, each file's reset() deleted the other's log and registry copy
 * mid-run, and 6 of 30 tests failed ("qeth15 has no vault address", ENOENT on mark-vaults.jsonl) while
 * every file passed on its own. Each file now gets its own copy, so they cannot meet.
 *
 * The registry in the copy is a fixed fixture (fixtures/deploy-mark-vault/leverage-vaults.json, the
 * committed registry of 2026-11-28), not the live keeper/leverage-vaults.json: a deployment or a
 * hand-written address in the live registry no longer changes what these tests see.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { KEEPER_DIR as REAL_KEEPER, REPO } from './leverage-helpers.mjs';

export const REGISTRY_FIXTURE = path.join(REAL_KEEPER, 'test', 'fixtures', 'deploy-mark-vault', 'leverage-vaults.json');

/** Builds the copy (the .mjs files, artifacts/, rulebooks/, the fixture registry, node_modules linked), removed after the file's tests. Returns its keeper/ dir. */
export function keeperSandbox(prefix = 'mark-vault-sandbox-') {
  // realpath: macOS os.tmpdir() is a symlink (/var → /private/var) and the tool runs main() only when argv[1] resolves to its own import.meta.url
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  const k = path.join(root, 'keeper');
  fs.mkdirSync(k, { recursive: true });
  for (const f of fs.readdirSync(REAL_KEEPER)) if (f.endsWith('.mjs')) fs.copyFileSync(path.join(REAL_KEEPER, f), path.join(k, f));
  fs.cpSync(path.join(REAL_KEEPER, 'artifacts'), path.join(k, 'artifacts'), { recursive: true });
  fs.cpSync(path.join(REAL_KEEPER, 'rulebooks'), path.join(k, 'rulebooks'), { recursive: true });
  fs.copyFileSync(REGISTRY_FIXTURE, path.join(k, 'leverage-vaults.json'));
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  return k;
}
