// @vitest-environment node
// The proof (#1739), unsent text: `keep text` saves it on the PC under a target, `texts` reads it in full, a second
// keep hands back the first, and it survives the host stopping until `discard texts` returns it.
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
  root = mkdtempSync(path.resolve('out/cli-proof-kept-text-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

test('unsent text is kept, read in full, replaced with the earlier text returned, and discarded', async () => {
  const home = path.join(root, 'pc');
  const pc = profile(program.file, home);
  await startTeam(pc, root, writeDataRoom(root));
  const target = 'question:q_1:response';
  const first = 'Permits are held by the project company,\nwith two renewals pending.';
  done(await pc.json('keep', 'text', target, first));
  expect(done(await pc.json('texts')).texts).toMatchObject([{ target, text: first }]);
  expect(done(await pc.json('keep', 'text', target, 'Second wording')).replaced).toBe(first);
  await stopHostsUnder(home);
  expect(done(await pc.json('texts', target)).texts).toMatchObject([{ target, text: 'Second wording' }]);
  expect(done(await pc.json('discard', 'texts', target))).toMatchObject({ target, text: 'Second wording' });
  expect((await pc.run(['texts', target])).code).toBe(1);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
