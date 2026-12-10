// @vitest-environment node
// The proof (#1739), the linked Q&A log, the model, and a deal's place among a person's deals.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import { processTimeout } from './hostLifecycleHarness';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-log-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

office('a workbook is imported before linking the Q&A log', async () => {
  pc = profile(program.file, path.join(root, 'pc'));
  await startTeam(pc, root, writeDataRoom(root));
  const { file, questions } = await qaWorkbook(root);
  expect(questions.length).toBeGreaterThanOrEqual(2_000);
  const preview = done(await pc.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', file, '--preview-id', preview.previewId, '--deal', '1');
  expect(done(await pc.json('questions', '--deal', '1')).total).toBe(questions.length);
}, processTimeout);

office('the Q&A log is linked, shown and retried', async () => {
  const folder = path.join(root, 'questions');
  mkdirSync(folder);
  const linked = done(await pc.json('log', '--name', 'Proseware Q&A', '--folder', folder, '--deal', '1'));
  // linking starts the log's first update, which a slow disk keeps running a while: wait for it to end
  const shown = await until('the linked log to finish updating', async () => done(await pc.json('log', '--deal', '1')),
    (log: { state: string }) => log.state !== 'updating');
  expect(shown).toMatchObject({ file: 'Project Proseware Q&A log.xlsx', state: 'idle' });
  expect(done(await pc.json('log', '--retry', '--deal', '1'))).toMatchObject({ kind: 'updated' });
  expect(linked.opId).toMatch(/^op_/);
}, processTimeout);

office('the model is set and the deal can be left, joined and deleted', async () => {
  done(await pc.json('model', '--model', 'fast'));
  expect(done(await pc.json('model'))).toMatchObject({ using: 'fast' });
  const dealId = done(await pc.json('status', '--deal', '1')).deal.id;
  await approved(pc, 'leave', 'deals', '--deal', '1');
  done(await pc.json('join', 'deals', '--deal', dealId));
  // deleting a deal asks for its exact name, then a yes, at a terminal
  const typed = await pc.terminal(['Project Proseware', 'y'], 'delete', 'deals', dealId);
  expect(typed.code, typed.out).toBe(0);
  expect(done(await pc.json('deals')).items).toEqual([]);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
