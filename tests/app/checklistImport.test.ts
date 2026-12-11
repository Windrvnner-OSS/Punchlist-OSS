import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { ApplyChecklistImport, PreviewChecklistImport } from '../../src/app/actions/checklistImport';
import { listId, norm } from '../../src/domain/checklist';
import { fail, ok, resultValue } from '../../src/domain/result';
import type { LineRead } from '../../src/domain/listRead';
import { checklistSpreadsheet, portfolioFile } from '../fixtures/checklistSpreadsheet';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { recoveryApp } from './recoveryKit';

vi.setConfig(processDeadlines('testTimeout'));

const HEADING = 'Portfolio project diligence';
const NOTE = 'Cover note for counsel';

function modelRead(line: string, index: number, last: number): LineRead[] {
  const n = index + 1;
  if (index === 0) return [{ n, k: 'section' }];
  if (index === last) return [{ n, k: 'left' }];
  return line ? [{ n, k: 'item' }] : [];
}

it('ties out and installs a pasted portfolio checklist even when some comparisons are unavailable', async () => {
  const { store, repo } = recoveryApp();
  try {
    await store.boot();
    const questions = portfolioQuestions();
    const lines = [HEADING, '', ...questions, questions[0], NOTE];
    const answers = lines.flatMap((line, at) => modelRead(line, at, lines.length - 1));
    const readList = vi.fn<NonNullable<typeof store.services.ai.readList>>(async ({ thorough }) =>
      ok({ lines: thorough ? answers : answers.filter(({ n }) => n !== 4) }));
    store.services.ai.readList = readList;
    store.services.ai.reword = async () => ok([
      { at: 1, text: 'Confirm the agreement assignment to the project company' },
      { at: 2, text: 'Provide the current net yield estimate' },
      { at: 2_376, text: 'Provide alternative wording for the repeated request' },
    ]);
    const missed = { kind: 'unreachable' as const, at: [3], cause: 'claude (m): ECONNRESET' };
    store.services.ai.sameMeaning = async () => ok({ pairs: [], missed });
    const reviewed = resultValue(await PreviewChecklistImport.run(store, { layer: 'broad', text: lines.join('\n') }));
    expect(readList.mock.calls.map(([request]) => request.thorough)).toEqual([undefined, true]);
    expect(reviewed.items).toHaveLength(2_377);
    expect(reviewed.items[0]).toEqual({ text: norm(questions[0]), section: HEADING, workstream: 'Other' });
    expect(reviewed.left).toEqual([{ line: 2_380, text: NOTE }]);
    expect(reviewed.duplicates).toEqual([{ a: 0, b: 2_376, inAgainst: false, why: 'Worded the same' }]);
    expect(reviewed.rewords.map(({ at }) => at)).toEqual([1, 2]);
    expect(reviewed.missed).toEqual([3]);
    expect(reviewed.errors.same).toMatchObject({ kind: 'unreachable', cause: 'claude (m): ECONNRESET' });
    resultValue(await ApplyChecklistImport.run(store, { ...reviewed, remove: [2_376], useReword: [1, 2] }));
    const saved = store.get().firmList[listId('broad', '')];
    expect(saved.items.slice(1, 3).map(({ was }) => was)).toEqual(questions.slice(1, 3).map(norm));
    expect(saved.items).toHaveLength(2_376);
    expect(Object.keys(store.get().firmList)).toEqual([saved.id]);
  } finally {
    store.closing();
    await repo.close();
  }
});

it('uses the exact columns of a portfolio workbook after a model read fails', async () => {
  const { store, repo } = recoveryApp();
  try {
    await store.boot();
    const questions = portfolioQuestions();
    const file = await portfolioFile(questions);
    const bytes = new Uint8Array(await file.arrayBuffer());
    store.services.fs.readPath = async () => ok({ name: file.name, bytes });
    store.services.sheets = checklistSpreadsheet;
    const unavailable = fail({ kind: 'unreachable', message: 'Could not reach the model' });
    store.services.ai.readList = async () => unavailable;
    const input = { path: file.name, layer: 'technology' as const, name: 'Renewables' };
    expect(await PreviewChecklistImport.run(store, input)).toEqual(unavailable);
    const reviewed = resultValue(await PreviewChecklistImport.run(store, {
      ...input, headerRow: 2, columns: { item: 2, section: 1, subsection: 3 }, askSame: true, askReword: false,
    }));
    expect(reviewed.items.map(({ text }) => text)).toEqual([...questions, questions[0]].map(norm));
    expect(reviewed.items.at(-1)).toMatchObject({ section: 'Project agreements', subsection: 'Financing' });
    expect(reviewed.left).toHaveLength(1);
    expect(reviewed.duplicates).toContainEqual({ a: 0, b: 2_376, inAgainst: false, why: 'Worded the same' });
    resultValue(await ApplyChecklistImport.run(store, { ...reviewed, remove: [2_376] }));
    const saved = store.get().firmList[listId('technology', 'Renewables')];
    expect(saved).toMatchObject({ file: file.name });
    expect(saved.items).toHaveLength(2_376);
    expect(Object.keys(store.get().firmList)).toEqual([saved.id]);
  } finally {
    store.closing();
    await repo.close();
  }
});
