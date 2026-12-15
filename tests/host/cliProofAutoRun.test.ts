// @vitest-environment node
// The proof (#1739), the follow-up after indexing: the built program looks up and checks by itself when a deal's
// documents are indexed, and `--auto-run=false` skips it for that run.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { buildProofProgram, profile, proofWait, stopHostsUnder } from '../cli/proof/program';
import { approved, done, writeDataRoom, type Pc } from '../cli/proof/team';
import { processTimeout } from './hostLifecycleHarness';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

let program: { dir: string; file: string };
let root: string;
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-autorun-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

const CHECKLIST = [
  'Section: Legal',
  'The lock-up ratio is the same in the credit agreement and the term sheet',
  'The term sheet is signed',
  'The financial model has been audited',
].join('\n');

const runsOf = async () => done(await pc.json('usage', '--deal', '1'))
  .entries.map((entry: { run: string }) => entry.run);
const autoRun = async () => done(await pc.json('status', '--deal', '1')).autoRun;

test('a deal with a checklist is looked up and checked by itself once its folders are indexed', async () => {
  pc = profile(program.file, path.join(root, 'pc-a'));
  const shared = path.join(root, 'shared');
  mkdirSync(shared, { recursive: true });
  const login = await pc.run(['login'], 'sk-proof\n');
  expect(login.code, login.stdout + login.stderr).toBe(0);
  done(await pc.json('team', '--folder', shared));
  done(await pc.json('add', 'deals', '--name', 'Proseware'));
  const preview = done(await pc.json('import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST));
  done(await pc.json('import', 'items', '--preview-handle', preview.preview));

  const vdr = writeDataRoom(root);
  done(await pc.json('add', 'folders', '--folders', JSON.stringify([{ path: vdr }]), '--deal', '1'));
  await vi.waitFor(async () => {
    const runs = await runsOf();
    const state = JSON.stringify(await autoRun());
    expect(runs, `the automatic lookup (autoRun ${state})`).toEqual(expect.arrayContaining(['keyinfo']));
    expect(runs, 'the automatic first check').toEqual(expect.arrayContaining(['firstPass']));
    expect(await autoRun()).toBeNull();
  }, proofWait('the lookup and first check to run by themselves'));
  const standing = done(await pc.json('items', '--standing', '--deal', '1'));
  expect(standing.counts.all).toBe(3);
}, processTimeout);

test('--auto-run=false skips the lookup and the first check for that run, and status says so', async () => {
  const vdr = writeDataRoom(path.join(root, 'second'));
  // the same documents as the first deal's, so the host asks for approval first
  await approved(pc, 'add', 'deals', '--name', 'Quiet deal', '--auto-run=false', '--folders',
    JSON.stringify([{ path: vdr }]));
  await vi.waitFor(async () => {
    const status = done(await pc.json('status', '--deal', '2'));
    expect(status.deal.stage).toBe('ready');
    expect(status.autoRun, JSON.stringify(status.indexing)).toMatchObject({ state: 'declined' });
  }, proofWait('the second deal to be indexed'));
  const usage = done(await pc.json('usage', '--deal', '2'));
  expect(usage.entries.map((entry: { run: string }) => entry.run)).not.toContain('keyinfo');
  expect(usage.entries.map((entry: { run: string }) => entry.run)).not.toContain('firstPass');
  done(await pc.json('look', 'up', '--deal', '2'));
  expect(done(await pc.json('status', '--deal', '2')).autoRun).toBeNull();
}, processTimeout);
