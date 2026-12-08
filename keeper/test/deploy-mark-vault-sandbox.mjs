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
 *
 * The artifact in the copy is, by default, also a fixed fixture: the QuadrixIndexVault artifact before
 * 2026-12-08 (fixtures/deploy-mark-vault/QuadrixIndexVault-before-2026-12-08.json, byte for byte the
 * keeper/artifacts/QuadrixIndexVault.json those vaults ran). The deployment path the tests drive was
 * written for that constructor; the live artifact (constructor with the guardian) is refused for a
 * deployment, and a test that needs it passes { artifact: LIVE_ARTIFACT_PATH }.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { KEEPER_DIR as REAL_KEEPER, REPO } from './leverage-helpers.mjs';

export const REGISTRY_FIXTURE = path.join(REAL_KEEPER, 'test', 'fixtures', 'deploy-mark-vault', 'leverage-vaults.json');
export const FLOW_ARTIFACT_PATH = path.join(REAL_KEEPER, 'test', 'fixtures', 'deploy-mark-vault', 'QuadrixIndexVault-before-2026-12-08.json');
export const LIVE_ARTIFACT_PATH = path.join(REAL_KEEPER, 'artifacts', 'QuadrixIndexVault.json');
/** The artifact the sandbox runs by default (see above) — what the tests' mock nodes answer with. */
export const FLOW_ARTIFACT = JSON.parse(fs.readFileSync(FLOW_ARTIFACT_PATH, 'utf8'));
/** keeper/deploy-mark-vault.mjs expectedRuntime(), for FLOW_ARTIFACT: its runtime code with the immutable usd filled in. */
export function flowExpectedRuntime(usd) {
  const b = FLOW_ARTIFACT.deployedBytecode.replace(/^0x/, '').toLowerCase().split('');
  const word = usd.replace(/^0x/, '').toLowerCase().padStart(64, '0');
  for (const r of Object.values(FLOW_ARTIFACT.immutableReferences).flat()) for (let i = 0; i < 64; i++) b[r.start * 2 + i] = word[i];
  return `0x${b.join('')}`;
}

/** Builds the copy (the .mjs files, artifacts/ with `artifact` as QuadrixIndexVault.json, rulebooks/, the fixture registry, node_modules linked), removed after the file's tests. Returns its keeper/ dir. */
export function keeperSandbox(prefix = 'mark-vault-sandbox-', { artifact = FLOW_ARTIFACT_PATH } = {}) {
  // realpath: macOS os.tmpdir() is a symlink (/var → /private/var) and the tool runs main() only when argv[1] resolves to its own import.meta.url
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  const k = path.join(root, 'keeper');
  fs.mkdirSync(k, { recursive: true });
  for (const f of fs.readdirSync(REAL_KEEPER)) if (f.endsWith('.mjs')) fs.copyFileSync(path.join(REAL_KEEPER, f), path.join(k, f));
  fs.cpSync(path.join(REAL_KEEPER, 'artifacts'), path.join(k, 'artifacts'), { recursive: true });
  fs.copyFileSync(artifact, path.join(k, 'artifacts', 'QuadrixIndexVault.json'));
  fs.cpSync(path.join(REAL_KEEPER, 'rulebooks'), path.join(k, 'rulebooks'), { recursive: true });
  fs.copyFileSync(REGISTRY_FIXTURE, path.join(k, 'leverage-vaults.json'));
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  return k;
}
