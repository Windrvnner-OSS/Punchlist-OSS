// @vitest-environment node
// The proof (#1739), work cut short: an action whose write never landed is listed as interrupted, then retried or
// discarded. The state is what a crash in the middle of a write leaves in the install's journal.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { waitedTestTimeout } from '../deadlines';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { approved, done, startTeam, writeDataRoom } from '../cli/proof/team';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-crash-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, waitedTestTimeout);

type Journal = Record<string, { data: Record<string, any> }>;
const RETRIED = 'op_01M93VM8BB93X6NZC17B12NRZ1';
const DISCARDED = 'op_01M93VM8BB93X6NZC17B12NRZ2';

/** Write a response that never landed: the journal holds its action as pending in a window that is gone. */
function leaveUnfinished(
  journal: Journal, template: string, question: { id: string; rev: number }, text: string, id: string,
) {
  const key = Object.keys(journal).find((name) => name.endsWith(template)) as string;
  const { results: _r, resultRevs: _v, resultAt: _a, settledAt: _s, ...rest } = journal[key].data;
  journal[key.replace(template, id)] = { ...journal[key], data: { ...rest, id, state: 'pending', window: 'gone',
    input: { ...rest.input, response: text }, targets: [question.id], baseRevs: { [question.id]: question.rev } } };
}

test('a write cut short is listed as interrupted, then retried, and another is discarded', async () => {
  const home = path.join(root, 'pc');
  const pc = profile(program.file, home);
  await startTeam(pc, root, writeDataRoom(root));
  done(await pc.json('add', 'questions', '--text', 'Who holds the permits?', '--deal', '1'));
  done(await pc.json('add', 'questions', '--text', 'Where is the site?', '--deal', '1'));
  const asked = done(await pc.json('questions', '--deal', '1')).items;
  const first = done(await pc.json('answer', 'questions', asked[0].id, 'First', '--deal', '1')).opId;
  const second = done(await pc.json('answer', 'questions', asked[1].id, 'Second', '--deal', '1')).opId;
  const now = done(await pc.json('questions', '--deal', '1')).items;

  // the host dies; what it left in the journal is two writes that never landed
  await stopHostsUnder(home);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const opsFile = readdirSync(path.join(home, 'local')).find((name) => name.startsWith('ops-')) as string;
  const file = path.join(home, 'local', opsFile);
  const journal = JSON.parse(readFileSync(file, 'utf8')) as Journal;
  leaveUnfinished(journal, first, now[0], 'Late first', RETRIED);
  leaveUnfinished(journal, second, now[1], 'Late second', DISCARDED);
  writeFileSync(file, JSON.stringify(journal));

  expect((await pc.run(['login'], 'sk-proof\n')).code).toBe(0);
  const listed = done(await pc.json('status', '--deal', '1')).interrupted;
  expect(listed.map((row: { id: string }) => row.id).sort()).toEqual([RETRIED, DISCARDED].sort());
  done(await pc.json('retry', RETRIED));
  expect(done(await pc.json('questions', '--deal', '1')).items.find((row: { id: string }) => row.id === asked[0].id))
    .toMatchObject({ response: 'Late first' });
  await approved(pc, 'discard', DISCARDED);
  expect(done(await pc.json('status', '--deal', '1')).interrupted).toEqual([]);
  expect(done(await pc.json('questions', '--deal', '1')).items.find((row: { id: string }) => row.id === asked[1].id))
    .toMatchObject({ response: 'Second' });
}, processTimeout * 4);
