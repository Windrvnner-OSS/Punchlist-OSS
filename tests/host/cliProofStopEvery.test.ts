// @vitest-environment node
// The proof (#2009), commands that are interrupted: for each long command, its model call is held, the person closes
// the command's terminal, and then the deal is free for the same command, finished work is kept, the failure log
// holds no stop, and `stop host` completes.
import { processDeadlines } from '../setup/processDeadlines';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, expect, test, vi } from 'vitest';
import { proofWait, until } from '../cli/proof/program';
import { pdf, put } from '../e2e/kit';
import { done, type Pc } from '../cli/proof/team';
import {
  killCli, noFailures, startCli, type Holds,
} from './cliProofStopKit';
import { processTimeout } from '../deadlines';
import { QUESTIONS, startDraftTeam, stopProof } from './cliProofDraftResumeKit';
import { hasHostOffice } from './hostWorkData';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const office = test.skipIf(!hasHostOffice);
const fixture = stopProof('stop-every', QUESTIONS, { observeStopProof: true });
let pc: Pc;
let holds: Holds;
const peerHandoff = () => path.join(fixture.root, 'peer-left');
const checkWatch = () => path.join(fixture.root, 'check-watch');
const completedWatches = () => existsSync(checkWatch()) ? readFileSync(checkWatch(), 'utf8').split('\n').length - 1 : 0;

async function modelHandoff(kind: Parameters<Holds['held']>[0], event: 'asked' | 'ended', count = 1) {
  await vi.waitFor(() => expect(holds.count(kind, event), `${kind} model calls ${event}`).toBeGreaterThanOrEqual(count),
    proofWait(`${kind} model calls to be ${event}`));
}

const peerEvents = () => existsSync(peerHandoff()) ? readFileSync(peerHandoff(), 'utf8').split('\n') : [];

async function peerLeft(name: string) {
  await vi.waitFor(() => expect(peerEvents(), `the host acknowledged the ${name} peer's disconnect`).toContain(name),
    proofWait(`the host to acknowledge the ${name} peer’s disconnect`));
}
beforeAll(async () => {
  if (!hasHostOffice) return;
  const team = await startDraftTeam(fixture.program, fixture.root, {
    checklist: true,
    observe: { PUNCHLIST_PROOF_PEER_LEFT: peerHandoff(), PUNCHLIST_PROOF_CHECK_WATCH: checkWatch() },
  });
  pc = team.client;
  holds = team.gates;
  expect(done(await pc.json('questions', '--deal', '1')).total).toBe(QUESTIONS);
  await noFailures(pc);
}, processTimeout);

office('an interrupted ask answers from what it found, and the next ask works', async () => {
  holds.hold('CHAT');
  const first = startCli(
    pc, fixture.program.file, holds.env, 'ask', '--message', 'What is the lock-up?', '--deal', '1',
  );
  await modelHandoff('CHAT', 'asked');
  await killCli(first);
  await peerLeft('Chat');
  // Stop answers from what was found (docs/decisions.md): the turn in flight is let finish, not cut
  expect(holds.count('CHAT', 'ended')).toBe(0);
  holds.release('CHAT');
  const stopped = await until('the interrupted answer to be saved', async () => done(await pc.json('chats', '1',
    '--deal', '1')), (chat) => chat.messages[1]?.state !== 'answering');
  expect(stopped.messages[1]).toMatchObject({ state: 'done', research: { steps: [{ kind: 'stop' }] } });
  const again = done(await pc.json('ask', '--message', 'What is the lock-up now?', '--deal', '1'));
  expect(again.state).toBe('done');
  await noFailures(pc);
});

office('an interrupted check frees the deal for the next check and keeps its findings', async () => {
  holds.hold('CHECK');
  const first = startCli(pc, fixture.program.file, holds.env, 'check', '--deal', '1');
  await modelHandoff('CHECK', 'asked');
  await killCli(first);
  await modelHandoff('CHECK', 'ended');
  // the stopped check owned its round's reading: nothing in the background asks the model again (#2009)
  const asked = holds.count('CHECK', 'asked');
  const watches = completedWatches();
  await vi.waitFor(() => expect(completedWatches(), 'the round watcher ran again').toBeGreaterThan(watches),
    proofWait('the round watcher to run again'));
  expect(holds.count('CHECK', 'asked')).toBe(asked);
  holds.release('CHECK');
  expect(done(await pc.json('check', '--deal', '1'))).toMatchObject({ checklistItems: 3 });
  expect(done(await pc.json('findings', '--deal', '1')).items).toHaveLength(1);
  await noFailures(pc);
});

office('an interrupted brief frees the deal for the next brief', async () => {
  holds.hold('BRIEF');
  const first = startCli(pc, fixture.program.file, holds.env, 'brief', '--deal', '1');
  await modelHandoff('BRIEF', 'asked');
  await killCli(first);
  await modelHandoff('BRIEF', 'ended');
  holds.release('BRIEF');
  expect(done(await pc.json('brief', '--deal', '1')).paragraphs).toHaveLength(1);
  await noFailures(pc);
});

office('an interrupted look for new documents leaves the look running, and it reads the new document', async () => {
  holds.hold('AFFECTS');
  put(path.join(fixture.root, 'vdr'), '02 Legal/Side letter.pdf', pdf('side letter lock-up 1.25x', 2));
  const first = startCli(pc, fixture.program.file, holds.env, 'scan', 'docs', '--deal', '1');
  // A watcher can start the shared look before this CLI reaches the host.
  await vi.waitFor(() => {
    expect(peerEvents(), 'the scan caller joined the shared look').toContain('LookForNewDocuments:joined');
    expect(holds.count('AFFECTS', 'asked'), 'the look reached the model').toBeGreaterThan(0);
  }, proofWait('the scan caller to join and the look to reach the model'));
  await killCli(first);
  // the look is the deal's own work, shared by every caller, so a caller's stop leaves its model call running (#2009)
  await peerLeft('LookForNewDocuments');
  expect(holds.count('AFFECTS', 'ended')).toBe(0);
  holds.release('AFFECTS');
  await until('the new document to be read', () => pc.json('status', '--deal', '1'),
    (status) => status.body?.data?.indexing?.files === 4);
  expect(done(await pc.json('scan', 'docs', '--deal', '1'))).toEqual({ outcome: 'same' });
  await noFailures(pc);
});

office('stop host completes after the interrupted commands', async () => {
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
});
