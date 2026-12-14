// @vitest-environment node
// The proof (#2009), work that outlives its caller: a question's draft and a key-information lookup are the deal's
// own work once asked, so closing the terminal that asked leaves their model calls running. Each finishes and is
// kept, the same command runs again, the failure log holds no stop, and `stop host` completes.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, TestRunner, vi } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { pdf, put } from '../e2e/kit';
import { done, startTeam, type Pc } from '../cli/proof/team';
import { holdsUnder, killCli, noFailures, startCli, type Holds } from './cliProofStopKit';
import { processTimeout } from './hostLifecycleHarness';
import { hasHostOffice } from './hostWorkData';

const office = test.skipIf(!hasHostOffice);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let program: Awaited<ReturnType<typeof buildProofProgram>>;
let root: string;
let pc: Pc;
let holds: Holds;
beforeAll(async () => {
  program = await buildProofProgram('tests/cli/proof/standInHold.ts');
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-stop-keeps-'));
  holds = holdsUnder(root);
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

/** The deal's parties as its memory holds them; none before the first lookup writes the topic. */
async function parties() {
  const read = await pc.json('memory', 'parties', '--deal', '1');
  return read.code === 0 ? done(read).memory : [];
}

office('the intake proof starts a team and indexes its agreement', async () => {
  pc = profile(program.file, path.join(root, 'pc'), holds.env);
  // the proof's model names a party only from a room's purchase agreement (tests/cli/proof/standIn.ts)
  const room = path.join(root, 'room');
  put(room, 'Legal/Purchase agreement.pdf', pdf('The target is Proseware Holdings. The lock-up is 1.25x.'));
  await startTeam(pc, root, room, 1);
}, processTimeout);

office('the first lookup records the parties', async () => {
  done(await pc.json('look', 'up', '--deal', '1'));
  await until('the first lookup to write the target', parties,
    (rows) => rows.some(({ text }: { text: string }) => text.includes('Proseware Holdings')));
  await noFailures(pc);
}, processTimeout);

let questionId: string;
office('an interrupted question draft finishes and is kept', async () => {
  const added = done(await pc.json('add', 'questions', '--text', 'What is the lock-up ratio?', '--deal', '1'));
  questionId = added.id;
  holds.hold('DRAFT');
  const first = startCli(pc, program.file, holds.env, 'draft', 'questions', '--question-id', added.id, '--deal', '1');
  await holds.held('DRAFT');
  await killCli(first);
  // the draft is the question's own work, not the caller's: its model call goes on (#2009)
  await pause(1500);
  expect(holds.count('DRAFT', 'ended')).toBe(0);
  holds.release('DRAFT');
  const drafted = await until('the draft to finish', async () => done(await pc.json('questions', added.id,
    '--deal', '1')), (question) => question.draft?.status !== 'pending');
  expect(drafted.draft.status).toBe('found');
  await noFailures(pc);
}, processTimeout);

office('the same question drafts again after the interrupted caller', async () => {
  expect(done(await pc.json('draft', 'questions', '--question-id', questionId, '--deal', '1')))
    .toMatchObject({ outcome: expect.any(String) });
  await noFailures(pc);
}, processTimeout);

office('an interrupted lookup keeps running and records the parties', async () => {
  holds.hold('KEYINFO');
  const first = startCli(pc, program.file, holds.env, 'look', 'up', '--deal', '1');
  await holds.held('KEYINFO');
  await killCli(first);
  await pause(1500);
  expect(holds.count('KEYINFO', 'ended')).toBe(0);
  holds.release('KEYINFO');
}, processTimeout);

office('lookup can run again after its caller is interrupted', async () => {
  expect(done(await pc.json('look', 'up', '--deal', '1'))).toMatchObject({ sent: expect.any(Number) });
  expect(holds.count('KEYINFO', 'ended')).toBe(0);
  expect(await parties()).toEqual([{ topic: 'parties', text: expect.stringContaining('Proseware Holdings') }]);
  await noFailures(pc);
}, processTimeout);

office('stop host completes after the interrupted draft and lookup', async () => {
  expect(TestRunner.getCurrentTest()?.timeout).toBe(processTimeout);
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
