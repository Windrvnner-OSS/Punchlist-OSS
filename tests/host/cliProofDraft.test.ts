// @vitest-environment node
// The proof (#1739), the question side: drafting, using and discarding responses, Draft All, answers and unresolved
// points.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { allPages, approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { importQaCsv } from '../cli/proof/qaCsv';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { holdsUnder } from './cliProofStopKit';
import type { Question } from '../../src/domain/model';
import { processTimeout } from './hostLifecycleHarness';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram('tests/cli/proof/standInHold.ts');
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-draft-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

const responseText = 'The lock-up is 1.25x in the agreement. [1]';
const headers = ['No.', 'Question', 'Response', 'Status'];
const listQuestions = async (pc: Pc): Promise<Question[]> => (
  await allPages(pc, (data) => data.items, 'questions', '--deal', '1')
).rows;

function logRows() {
  return portfolioQuestions().map((text, at) => {
    const n = at + 1;
    const open = at % 197 === 0;
    const status = open ? 'open' : at % 2 ? 'closed' : 'answered';
    const response = status === 'answered' ? `Supporting schedule ${n} has been provided.` : '';
    return { n, text, response, status };
  });
}

function qaGrid(rows: ReturnType<typeof logRows>) {
  return [headers, ...rows.map((row) => [String(row.n), row.text, row.response, row.status])];
}

office('Draft All writes only the eligible questions in a mixed portfolio', async () => {
  const home = path.join(root, 'complete');
  const pc = profile(program.file, path.join(home, 'pc'));
  await startTeam(pc, home, writeDataRoom(home));
  const expected = logRows();
  await importQaCsv(pc, home, qaGrid(expected));
  const before = await listQuestions(pc);
  expect(before.map(({ n, text, response, status }) => ({ n, text, response, status }))).toEqual(expected);
  const [first, second] = before.filter((row) => row.status === 'open');
  const read = async (row: Question) => done(await pc.json('questions', String(row.n), '--deal', '1'));
  expect((await read(first)).id).toBe(first.id);
  expect((await read(second)).id).toBe(second.id);
  const draft = async (row: Question) => done(await pc.json('draft', 'questions', '--question-id', row.id,
    '--deal', '1'));
  expect(await draft(first)).toEqual({ questionId: first.id, outcome: 'drafted' });
  done(await pc.json('use', 'drafts', '--question-id', first.id, '--deal', '1'));
  expect(await read(first)).toMatchObject({ id: first.id, response: responseText });
  expect(await draft(second)).toEqual({ questionId: second.id, outcome: 'drafted' });
  done(await pc.json('discard', 'drafts', '--question-id', second.id, '--deal', '1'));
  expect((await read(second)).draft).toBeUndefined();

  const eligible = before.filter((row) => row.status === 'open' && row.id !== first.id);
  const drafted = new Set(eligible.map((row) => row.id));
  const { data } = await approved(pc, 'draft', 'all', '--deal', '1');
  expect(data).toEqual(eligible.map(({ id }) => ({ questionId: id, outcome: 'drafted' })));
  const after = await listQuestions(pc);
  expect(after.filter((row) => row.draft?.status === 'found').map(({ id, draft }) => ({ id, text: draft!.text })))
    .toEqual(eligible.map(({ id }) => ({ id, text: responseText })));
  const untouched = (row: Question) => row.id !== first.id && !drafted.has(row.id);
  expect(after.filter(untouched)).toEqual(before.filter(untouched));
}, processTimeout);

office('Stop Draft All leaves the unreached questions untouched', async () => {
  const home = path.join(root, 'stop');
  const holds = holdsUnder(home);
  const pc = profile(program.file, path.join(home, 'pc'), holds.env);
  await startTeam(pc, home, writeDataRoom(home));
  const rows = logRows();
  await importQaCsv(pc, home, qaGrid(rows));
  const before = await listQuestions(pc);
  expect(before.map(({ n, text, response, status }) => ({ n, text, response, status }))).toEqual(rows);
  const eligible = before.filter((row) => row.status === 'open');

  const waiting = await pc.json('draft', 'all', '--deal', '1');
  expect(waiting.code).toBe(3);
  holds.hold('DRAFT');
  const running = pc.json('--approve', waiting.body.data.receipt);
  try {
    await Promise.race([holds.held('DRAFT', 4), running.then((result) => {
      throw new Error(`Draft All ended before the four in-flight requests: ${result.stdout}`);
    })]);
    expect(holds.count('DRAFT', 'asked')).toBe(4);
    expect(done(await pc.json('stop', 'drafting', '--deal', '1'))).toBeNull();
  } finally {
    holds.release('DRAFT');
    await running;
  }
  expect(done(await running)).toEqual(eligible.map(({ id }, at) => ({
    questionId: id, outcome: at < 4 ? 'drafted' : 'skipped',
  })));
  const started = new Set(eligible.slice(0, 4).map(({ id }) => id));
  const after = await listQuestions(pc);
  expect(after.filter((row) => !started.has(row.id))).toEqual(before.filter((row) => !started.has(row.id)));
  expect((await pc.json('stop', 'drafting', '--deal', '1')).body.error?.code).toBe('notFound');
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
