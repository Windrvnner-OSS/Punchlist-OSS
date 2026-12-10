// @vitest-environment node
// The proof (#1739), notices: `dismiss notices` and `run notices` take the numbers and ids `status` shows. A notice
// that is gone refuses a run and accepts a dismissal. The notices themselves are made in tests/host/notices.test.ts.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { done, startTeam, writeDataRoom } from '../cli/proof/team';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-notices-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

test('a notice that is gone is dismissed quietly and refuses to run', async () => {
  const pc = profile(program.file, path.join(root, 'pc'));
  await startTeam(pc, root, writeDataRoom(root));
  expect(done(await pc.json('status')).notices).toBeInstanceOf(Array);
  done(await pc.json('dismiss', 'notices', '999999'));
  const gone = await pc.run(['run', 'notices', '00000000-0000-4000-8000-000000000000']);
  expect(gone.code).toBe(1);
  expect(gone.stderr).toContain('no longer available');
  const malformed = await pc.run(['run', 'notices', 'not-an-id']);
  expect(malformed.code).toBe(1);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
