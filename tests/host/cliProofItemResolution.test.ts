// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { allPages, approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { processTimeout } from '../deadlines';

const deal = ['--deal', '1'];
const itemCount = 2400;
const answerCount = 120;
const fullCount = 100;
const fullAnswer = 'Settlement fixture: full audit report supplied.';
const partialAnswer = 'Settlement fixture: audit report summary supplied.';

type Standing = { id: string; text: string; standing: string; resolution?: unknown };
type Question = { id: string; status: string };
type Link = { itemId: string; questionId: string };

async function seedChecklist(pc: Pc) {
  const items = Array.from({ length: itemCount }, (_, index) => ({
    text: index % 20 === 0 ? `Audit report for site ${index}` : `Signed copy ${index} of the site agreement`,
    from: [{ layer: 'deal', value: '' }],
  }));
  for (let start = 0; start < items.length; start += 100) {
    done(await pc.json('add', 'items', '--items', JSON.stringify(items.slice(start, start + 100)), ...deal));
  }
  done(await pc.json('check', ...deal));
  const rows = await standing(pc);
  expect(rows).toHaveLength(itemCount);
  expect(new Set(rows.map(({ id }) => id)).size).toBe(itemCount);
  expect(rows.filter((row) => row.standing === 'satisfied')).toHaveLength(itemCount - answerCount);
  const gaps = rows.filter((row) => row.standing === 'gap');
  expect(gaps).toHaveLength(answerCount);
  return gaps;
}

/** Gaps asked one at a time with `add questions --linked-item`, so that flag stays proven. */
const askedOneByOne = new Set([0, 1, fullCount, fullCount + 1]);

/** The questions `add unresolved` created for the other gaps, in one confirmed batch. */
async function askTogether(pc: Pc, gaps: Standing[]): Promise<Map<string, string>> {
  const bulk = new Set(gaps.filter((_, index) => !askedOneByOne.has(index)).map(({ id }) => `i:${id}`));
  const preview = done(await pc.json('add', 'unresolved', '--preview', ...deal));
  const points = preview.points.filter(({ key }: { key: string }) => bulk.has(key));
  expect(points).toHaveLength(bulk.size);
  const { data } = await approved(pc, 'add', 'unresolved', '--points', JSON.stringify(points), '--links', '[]',
    ...deal);
  expect(data).toMatchObject({ added: bulk.size, linked: 0 });
  return new Map((data.results as { point: string; questionId: string }[]).map((r) => [r.point, r.questionId]));
}

async function answerGaps(pc: Pc, gaps: Standing[]) {
  const linked: Link[] = [];
  const together = await askTogether(pc, gaps);
  for (const [index, gap] of gaps.entries()) {
    const id = askedOneByOne.has(index)
      ? done(await pc.json('add', 'questions', '--text', `Provide ${gap.text}.`, '--linked-item', gap.id, ...deal)).id
      : together.get(`i:${gap.id}`);
    expect(id).toBeDefined();
    done(await pc.json('answer', 'questions', id as string, index < fullCount ? fullAnswer : partialAnswer, ...deal));
    linked.push({ itemId: gap.id, questionId: id as string });
  }
  const rows = await until('the full answers to settle their gaps', () => standing(pc),
    (rows) => rows.filter(({ standing }) => standing === 'person').length === fullCount);
  expect(rows).toHaveLength(itemCount);
  expect(rows.filter(({ standing }) => standing === 'satisfied')).toHaveLength(itemCount - answerCount);
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const [index, { itemId, questionId }] of linked.entries()) {
    const row = byId.get(itemId);
    if (index < fullCount) {
      expect(row).toMatchObject({
        standing: 'person', resolution: { status: 'resolved', source: { kind: 'response', questionId } },
      });
    } else {
      expect(row?.standing).toBe('gap');
      expect(row?.resolution).toBeUndefined();
    }
  }
  return linked.slice(0, fullCount);
}

async function markGapResolved(pc: Pc, gaps: Standing[]) {
  const target = gaps[fullCount]; // a gap whose partial answer left it open
  const note = 'Confirmed by phone call';
  const read = async () => (await standing(pc)).find(({ id }) => id === target.id);
  const marked = done(await pc.json('mark', 'items', target.id, '--status', 'resolved', '--note', note, ...deal));
  expect(await read()).toMatchObject({
    standing: 'person', resolution: { status: 'resolved', source: { text: note } },
  });
  done(await pc.json('undo', marked.undo.handle));
  const restored = await read();
  expect(restored?.standing).toBe('gap');
  expect(restored?.resolution).toBeUndefined();
}

async function standing(pc: Pc): Promise<Standing[]> {
  return (await allPages(pc, (data) => data.items, 'items', '--standing', ...deal)).rows;
}

async function statuses(pc: Pc) {
  const { rows } = await allPages(pc, (data) => data.items, 'questions', ...deal);
  return (rows as Question[]).map(({ id, status }) => ({ id, status }));
}

async function closePreview(pc: Pc): Promise<{ questionId: string; where: string }[]> {
  return (await allPages(pc, (data) => data.items, 'close', 'settled', '--preview', ...deal)).rows;
}

async function closeSettled(pc: Pc, linked: Link[]) {
  const preview = await closePreview(pc);
  const sources = linked.map(({ questionId }) => ({ questionId, where: `Response to ${questionId}` }));
  expect(preview).toHaveLength(fullCount);
  expect(preview).toEqual(expect.arrayContaining(sources.map((source) => expect.objectContaining(source))));
  const before = await statuses(pc);
  const ids = linked.map(({ questionId }) => questionId);
  const { affected, data } = await approved(pc, 'close', 'settled', ...ids, ...deal);
  // The close list follows the log's order, which is not the order the questions were asked in.
  expect(affected.map(({ id }: { id: string }) => id).sort()).toEqual([...ids].sort());
  expect(await statuses(pc)).toEqual(before.map((question) =>
    (ids.includes(question.id) ? { ...question, status: 'closed' } : question)));
  done(await pc.json('undo', data.undo.handle));
  expect(await statuses(pc)).toEqual(before);
  expect(await closePreview(pc)).toEqual(preview);
}

async function closeFindingFromAnswer(pc: Pc) {
  const { id: findingId } = done(await pc.json('add', 'findings', '--title', 'Audit report missing',
    '--workstream', 'Finance', '--body', JSON.stringify(['The full report is outstanding.']), ...deal));
  const { id, number } = done(await pc.json('add', 'questions', '--text', 'Provide the missing report.',
    '--linked-finding', findingId, ...deal));
  done(await pc.json('answer', 'questions', id, fullAnswer, ...deal));
  const read = async () => done(await pc.json('findings', findingId, ...deal));
  const closed = await until('the answer to close the finding', read, (finding) => finding.status === 'closed');
  expect(closed.note).toBe(`Settled by the response to question ${number}: ${fullAnswer}`);
  const history = done(await pc.json('history', '--kind', 'finding', '--record', findingId, ...deal));
  const close = history.items.find((entry: { kind: string; to: string }) =>
    entry.kind === 'status' && entry.to === 'closed');
  expect(close?.opId).toBeDefined();
  done(await pc.json('undo', close.opId));
  const restored = await read();
  expect(restored.status).toBe('open');
  expect(restored.note ?? '').toBe('');
}

test('the built CLI checks the whole deal and settles linked gaps with sources and Undo', async () => {
  const program = await buildProofProgram(undefined, { proofPageSize: 200, proofCheckBatch: 100 });
  mkdirSync('out', { recursive: true });
  const root = mkdtempSync(path.resolve('out/cli-proof-resolution-'));
  try {
    const pc = profile(program.file, path.join(root, 'pc'));
    await startTeam(pc, root, writeDataRoom(root));
    const gaps = await seedChecklist(pc);
    const linked = await answerGaps(pc, gaps);
    await markGapResolved(pc, gaps);
    await closeSettled(pc, linked);
    await closeFindingFromAnswer(pc);
  } finally {
    await stopHostsUnder(root);
    rmSync(program.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
// A Linux run takes about 55 s (2,400 items checked, 120 answers); the deadline leaves room for slower disks.
}, processTimeout * 6);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
