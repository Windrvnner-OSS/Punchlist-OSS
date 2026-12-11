// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { allPages, approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { ITEMS } from '../fixtures/pastedList';
import { processTimeout } from './hostLifecycleHarness';

const deal = ['--deal', '1'];
const itemCount = 2400;
const answerCount = 120;
const responseFor = (index: number) => `Audit report ${index + 1} was delivered.\nSee the closing packet.`;

type Asked = { id: string; number: number; response: string; status: string };
type Gap = { id: string; text: string; need: string; standing: string; asked: Asked[] };
type Question = { id: string; status: string };
type Settlement = { questionId: string; where: string };

function proofItems() {
  const sites = [
    'array', 'substation', 'gen-tie', 'battery yard', 'O&M building', 'access road', 'laydown area',
    'collection system', 'met stations', 'switchyard', 'inverter pads', 'perimeter fencing', 'drainage',
    'cable route', 'water supply', 'SCADA system', 'spare parts store', 'interconnection yard',
    'operations annex', 'control room', 'transformer yard', 'communications tower', 'warehouse',
    'monitoring station', 'fire suppression system', 'maintenance shop',
  ];
  // These wordings exercise the scripted model's gap response across different checklist topics.
  const gaps = ITEMS.filter(({ t }) => !/lock-up|signed/i.test(t));
  return sites.flatMap((site) => gaps.map(({ t }) => ({
    text: `${t.replace(/[.;]$/, '')}, for the ${site}`,
    from: [{ layer: 'deal', value: '' }],
  }))).slice(0, itemCount);
}

async function seedChecklist(pc: Pc) {
  const items = proofItems();
  expect(items).toHaveLength(itemCount);
  for (let start = 0; start < items.length; start += 100) {
    done(await pc.json('add', 'items', '--items', JSON.stringify(items.slice(start, start + 100)), ...deal));
  }
  const rows = await standing(pc);
  expect(rows).toHaveLength(itemCount);
  expect(new Set(rows.map(({ id }) => id)).size).toBe(itemCount);
  return rows;
}

async function seedResponses(pc: Pc, rows: Gap[]) {
  // Only a spread of items is checked, because a full check of 2,400 items outlasts the proof's deadline.
  const pool = rows.filter((_row, index) => index % (itemCount / (answerCount * 2)) === 0);
  done(await pc.json('check', ...pool.map(({ id }) => id), ...deal));
  const gaps = await standing(pc, '--filter', 'gap');
  expect(gaps.length).toBeGreaterThanOrEqual(answerCount);
  const questions: Asked[] = [];
  for (const [index, gap] of gaps.slice(0, answerCount).entries()) {
    const text = `Provide the audit report for ${gap.text}.`;
    const { id, number } = done(await pc.json('add', 'questions', '--text', text, '--linked-item', gap.id, ...deal));
    const response = responseFor(index);
    done(await pc.json('answer', 'questions', id, response, ...deal));
    questions.push({ id, number, response, status: 'open' });
  }
  return { questions, linked: gaps.slice(0, answerCount) };
}

async function standing(pc: Pc, ...flags: string[]): Promise<Gap[]> {
  return (await allPages(pc, (data) => data.items, 'items', '--standing', ...flags, ...deal)).rows;
}

async function statuses(pc: Pc) {
  const { rows } = await allPages(pc, (data) => data.items, 'questions', ...deal);
  return (rows as Question[]).map(({ id, status }) => ({ id, status }));
}

async function closePreview(pc: Pc): Promise<Settlement[]> {
  return (await allPages(pc, (data) => data.items, 'close', 'settled', '--preview', ...deal)).rows;
}

async function markAndClose(pc: Pc, first: Gap, next: Gap, last: Gap) {
  const [document] = done(await pc.json('docs', ...deal)).items;
  const note = 'Audit report confirmed during the closing call.';
  const mark = async (gap: Gap, ...flags: string[]) => done(await pc.json('mark', 'items', gap.id, ...flags, ...deal));
  await mark(first, '--status', 'resolved', '--doc-id', document.docId, '--page', '1');
  await mark(next, '--status', 'resolved', '--note', note);
  await mark(last, '--status', 'resolved', '--question-id', last.asked[0].id);

  const sources = [
    { questionId: first.asked[0].id, where: `${document.docId}, p. 1` },
    { questionId: next.asked[0].id, where: note },
    { questionId: last.asked[0].id, where: `Response to ${last.asked[0].id}` },
  ];
  const clear = await mark(next, '--status', 'clear');
  expect(await closePreview(pc)).toMatchObject([sources[0], sources[2]]);
  done(await pc.json('undo', clear.undo.handle));
  expect(await closePreview(pc)).toMatchObject(sources);

  const before = await statuses(pc);
  const ids = sources.map(({ questionId }) => questionId);
  const { affected, data } = await approved(pc, 'close', 'settled', ...ids, ...deal);
  expect(affected.map(({ id }: { id: string }) => id)).toEqual(ids);
  expect(await statuses(pc)).toEqual(before.map((question) =>
    (ids.includes(question.id) ? { ...question, status: 'closed' } : question)));
  done(await pc.json('undo', data.undo.handle));
  expect(await statuses(pc)).toEqual(before);
  expect(await closePreview(pc)).toMatchObject(sources);
  expect((await standing(pc, '--filter', 'person')).map(({ id }) => id).sort())
    .toEqual([first.id, next.id, last.id].sort());
}

test('the built CLI resolves and closes linked checklist gaps with sources and Undo at deal scale', async () => {
  const program = await buildProofProgram(undefined, 200);
  mkdirSync('out', { recursive: true });
  const root = mkdtempSync(path.resolve('out/cli-proof-resolution-'));
  try {
    const pc = profile(program.file, path.join(root, 'pc'));
    await startTeam(pc, root, writeDataRoom(root));
    const rows = await seedChecklist(pc);
    const { questions, linked } = await seedResponses(pc, rows);
    const gaps = await standing(pc, '--filter', 'gap');
    expect(gaps.length).toBeGreaterThanOrEqual(answerCount);
    expect(await standing(pc)).toHaveLength(itemCount);
    const answered = gaps.filter(({ asked }) => asked.length);
    expect(answered.flatMap(({ asked }) => asked).sort((a, b) => a.number - b.number))
      .toEqual(questions);
    for (const [index, question] of questions.entries()) {
      expect(gaps.find(({ asked }) => asked.some(({ id }) => id === question.id))?.id)
        .toBe(linked[index].id);
      expect(question.number).toBe(index + 1);
    }
    const ordered = answered.sort((a, b) => a.asked[0].number - b.asked[0].number);
    const [first, next] = ordered;
    const last = ordered.at(-1)!;
    expect(last.asked[0].number).toBe(answerCount);
    expect(first.need).toBe('The model audit report');
    const advice = done(await pc.json('check', 'answers', '--question', first.need,
      '--answer', first.asked[0].response, ...deal));
    expect(advice).toMatchObject({ verdict: 'partly', why: 'It gives the ratio only.' });
    expect(await closePreview(pc)).toEqual([]);
    await markAndClose(pc, first, next, last);
  } finally {
    await stopHostsUnder(root);
    rmSync(program.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, processTimeout * 12);
