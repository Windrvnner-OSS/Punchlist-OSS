// @vitest-environment node
// A lost terminal frees its long command and keeps completed work (#2009).
import path from 'node:path';
import { expect, test } from 'vitest';
import { until } from '../cli/proof/program';
import { done, type Pc } from '../cli/proof/team';
import { pdf, put } from '../e2e/kit';
import { QUESTIONS, startDraftTeam, stopProof } from './cliProofDraftResumeKit';
import { killCli, noFailures, startCli, type Holds } from './cliProofStopKit';
import { processTimeout } from './hostLifecycleHarness';
import { hasHostOffice } from './hostWorkData';

const office = test.skipIf(!hasHostOffice);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const fixture = stopProof('stop-every', QUESTIONS);
let pc: Pc;
let holds: Holds;

/** A shared check's watcher looks every `timings.roundWatch` (10 s): long enough for it to have looked again. */
const WATCH_TWICE_MS = 12_000;

office('a deal with a checklist, a check and a Q&A log', async () => {
  const team = await startDraftTeam(fixture.program, fixture.root, { checklist: true });
  pc = team.client;
  holds = team.gates;
  expect(done(await pc.json('questions', '--deal', '1')).total).toBe(QUESTIONS);
  await noFailures(pc);
}, processTimeout * 6);

office('an interrupted ask answers from what it found, and the next ask works', async () => {
  holds.hold('CHAT');
  const first = startCli(pc, fixture.program.file, holds.env,
    'ask', '--message', 'What is the lock-up?', '--deal', '1');
  await holds.held('CHAT');
  await killCli(first);
  await pause(1500);
  // Stop answers from what was found (docs/decisions.md): the turn in flight is let finish, not cut
  expect(holds.count('CHAT', 'ended')).toBe(0);
  holds.release('CHAT');
  const stopped = await until('the interrupted answer to be saved', async () => done(await pc.json('chats', '1',
    '--deal', '1')), (chat) => chat.messages[1]?.state !== 'answering');
  expect(stopped.messages[1]).toMatchObject({ state: 'done', research: { steps: [{ kind: 'stop' }] } });
  const again = done(await pc.json('ask', '--message', 'What is the lock-up now?', '--deal', '1'));
  expect(again.state).toBe('done');
  await noFailures(pc);
}, processTimeout * 2);

office('an interrupted check frees the deal for the next check and keeps its findings', async () => {
  holds.hold('CHECK');
  const first = startCli(pc, fixture.program.file, holds.env, 'check', '--deal', '1');
  await holds.held('CHECK');
  await killCli(first);
  await holds.ended('CHECK');
  // the stopped check owned its round's reading: nothing in the background asks the model again (#2009)
  const asked = holds.count('CHECK', 'asked');
  await pause(WATCH_TWICE_MS);
  expect(holds.count('CHECK', 'asked')).toBe(asked);
  holds.release('CHECK');
  expect(done(await pc.json('check', '--deal', '1'))).toMatchObject({ checklistItems: 3 });
  expect(done(await pc.json('findings', '--deal', '1')).items).toHaveLength(1);
  await noFailures(pc);
}, processTimeout * 2);

office('an interrupted brief frees the deal for the next brief', async () => {
  holds.hold('BRIEF');
  const first = startCli(pc, fixture.program.file, holds.env, 'brief', '--deal', '1');
  await holds.held('BRIEF');
  await killCli(first);
  await holds.ended('BRIEF');
  holds.release('BRIEF');
  expect(done(await pc.json('brief', '--deal', '1')).paragraphs).toHaveLength(1);
  await noFailures(pc);
}, processTimeout * 2);

office('an interrupted look for new documents leaves the look running, and it reads the new document', async () => {
  put(path.join(fixture.root, 'vdr'), '02 Legal/Side letter.pdf', pdf('side letter lock-up 1.25x', 2));
  holds.hold('AFFECTS');
  const first = startCli(pc, fixture.program.file, holds.env, 'scan', 'docs', '--deal', '1');
  await holds.held('AFFECTS');
  await killCli(first);
  // the look is the deal's own work, shared by every caller, so a caller's stop leaves its model call running (#2009)
  await pause(1500);
  expect(holds.count('AFFECTS', 'ended')).toBe(0);
  holds.release('AFFECTS');
  await until('the new document to be read', () => pc.json('status', '--deal', '1'),
    (status) => status.body?.data?.indexing?.files === 4);
  expect(done(await pc.json('scan', 'docs', '--deal', '1'))).toEqual({ outcome: 'same' });
  await noFailures(pc);
}, processTimeout * 2);

office('stop host completes after the interrupted commands', async () => {
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
}, processTimeout);
