// @vitest-environment node
// The proof (#1739), the failure log: a draft the model service cannot answer is listed by `punchlist failures` with
// what went wrong, read from the failure log's own files.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-failures-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

test('a draft that fails is listed by the failures command with its cause', async () => {
  pc = profile(program.file, path.join(root, 'pc'), { PUNCHLIST_PROOF_UNHANDLED: path.join(root, 'unhandled.jsonl') });
  await startTeam(pc, root, writeDataRoom(root));
  expect(done(await pc.json('failures'))).toEqual([]);
  const added = done(await pc.json('add', 'questions', '--text', 'PROOF-REFUSE: what is the lock-up?', '--deal', '1'));
  await pc.json('draft', 'questions', '--question-id', added.id, '--deal', '1');
  const failures = done(await pc.json('failures'));
  expect(failures).toEqual([expect.objectContaining({ what: 'draft', id: added.id, cause: expect.any(String) })]);
  expect(failures[0].cause.length).toBeGreaterThan(0);
}, processTimeout * 4);
