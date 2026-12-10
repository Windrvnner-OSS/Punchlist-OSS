// @vitest-environment node
// The proof (#2009), a memo that is interrupted: the deal is free for a new memo and `stop host` completes.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { done, startTeam, writeDataRoom } from '../cli/proof/team';
import { killCli, startCli } from './cliProofStopKit';
import { processTimeout } from './hostLifecycleHarness';
import { hasHostOffice } from './hostWorkData';

let program: Awaited<ReturnType<typeof buildProofProgram>>;
let root: string;
beforeAll(async () => {
  program = await buildProofProgram('tests/cli/proof/standInHold.ts');
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-memo-stop-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

test.skipIf(!hasHostOffice)('an interrupted memo frees the deal for a new memo, and stop host completes', async () => {
  const hold = path.join(root, 'hold-memo');
  const pc = profile(program.file, path.join(root, 'pc'), { PUNCHLIST_PROOF_HOLD_MEMO: hold });
  await startTeam(pc, root, writeDataRoom(root));
  const out = path.join(root, 'out');
  mkdirSync(out);
  writeFileSync(hold, '');
  // the first memo reaches the model, which never answers; the person interrupts it
  const first = startCli(pc, program.file, { PUNCHLIST_PROOF_HOLD_MEMO: hold },
    'memo', '--to', path.join(out, 'first.docx'), '--deal', '1');
  await until('the memo to reach the model', async () => readFileSync(hold, 'utf8'), (text) => text.includes('asked'));
  await killCli(first);
  rmSync(hold);
  // the deal is free again: a new memo is made, not refused as already being made
  const second = done(await pc.json('memo', '--to', path.join(out, 'second.docx'), '--deal', '1'));
  expect(second.files.map((file: { format: string }) => file.format)).toEqual(['docx', 'pdf']);
  // the host stops although the first memo's model call is still waiting
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
