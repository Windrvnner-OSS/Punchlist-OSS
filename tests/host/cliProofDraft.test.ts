// @vitest-environment node
// The proof (#1739), the question side: drafting, using and discarding responses, Draft All, answers and unresolved
// points.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { waitedTestTimeout } from '../deadlines';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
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
  root = mkdtempSync(path.resolve('out/cli-proof-draft-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, waitedTestTimeout);

const questionsOf = async (...flags: string[]) => done(await pc.json('questions', ...flags, '--deal', '1')).items;

office('questions are drafted, used and discarded, then Draft All answers the rest', async () => {
  pc = profile(program.file, path.join(root, 'pc'), { PUNCHLIST_PROOF_UNHANDLED: path.join(root, 'unhandled.jsonl') });
  await startTeam(pc, root, writeDataRoom(root));
  const { file } = await qaWorkbook(root, 30);
  const preview = done(await pc.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', file, '--preview-id', preview.previewId, '--deal', '1');
  const [first, second] = await questionsOf();

  const drafted = done(await pc.json('draft', 'questions', '--question-id', first.id, '--deal', '1'));
  expect(drafted).toMatchObject({ outcome: expect.any(String) });
  done(await pc.json('use', 'drafts', '--question-id', first.id, '--deal', '1'));
  expect((await questionsOf('--text', first.text.split(' ')[0]))[0].id).toBeDefined();
  done(await pc.json('draft', 'questions', '--question-id', second.id, '--deal', '1'));
  done(await pc.json('discard', 'drafts', '--question-id', second.id, '--deal', '1'));

  // Draft All runs until it finishes; Stop is a command that reaches it from outside while it runs
  const waiting = await pc.json('draft', 'all', '--deal', '1');
  expect(waiting.code).toBe(3);
  const running = pc.json('--approve', waiting.body.data.receipt);
  let stopped = await pc.json('stop', 'drafting', '--deal', '1');
  let finished = false;
  void running.then(() => { finished = true; });
  while (stopped.code !== 0 && !finished) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    stopped = await pc.json('stop', 'drafting', '--deal', '1');
  }
  expect(done(await running)).toBeDefined();
  // once nothing is running, Stop says so as a refusal and not as a crash
  expect((await pc.json('stop', 'drafting', '--deal', '1')).body.error.code).toBe('notFound');
}, processTimeout * 6);
