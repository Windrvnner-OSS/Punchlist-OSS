// @vitest-environment node
import { expect, it } from 'vitest';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { actionData, checklistHost, generalId } from './hostedChecklistFixture';
import { waitedTestTimeout } from '../deadlines';

type Preview = { preview: string; items: { total: number; pages: number } };
type Applied = { undo: { handle: string } };
type Undone = { reverted: { records: string[] } };

it('applies and undoes a 2,376-item checklist used by 101 deals', async () => {
  const questions = portfolioQuestions();
  const app = await checklistHost(101, questions);
  const { preview, items } = actionData<Preview>(await app.preview());
  expect(items).toMatchObject({ total: 2376, pages: 96 });
  const applied = actionData<Applied>(await app.apply(preview, { remove: [2375], useReword: [1] }));
  expect(applied).toMatchObject({ items: 239875, deals: 101, missed: [], undo: {
    command: 'undo imports --checklist', target: generalId, count: 239876,
  } });
  const state = app.store.get();
  const handles = applied.undo.handle.split(',');
  expect(handles).toHaveLength(102);
  expect(handles.map((id) => state.ops[id].command)).toEqual([
    'BringInList', ...Array.from({ length: 101 }, () => 'AddDealItems'),
  ]);
  const list = state.firmList[generalId].items;
  expect(list).toHaveLength(2375);
  expect(list[1]).toMatchObject({ text: 'Reworded second request', was: questions[1] });
  expect(list.at(-1)?.text).toBe(questions[2374]);
  const counts = new Map<string, number>();
  for (const item of Object.values(state.items)) {
    if (item.off) continue;
    counts.set(item.dealId, (counts.get(item.dealId) ?? 0) + 1);
  }
  expect(Object.keys(state.deals).map((id) => counts.get(id))).toEqual(Array(101).fill(2375));
  expect(app.read).toHaveBeenCalledTimes(1);
  const response = await app.peer.dispatch({ name: 'UndoChecklistImport', input: { handle: applied.undo.handle } });
  const undone = actionData<Undone>(response);
  expect(undone).toMatchObject({ reverted: { label: 'Checklist import', count: 239876 }, left: [] });
  expect(undone.reverted.records).toHaveLength(239876);
  expect(app.store.get().firmList[generalId]).toBeUndefined();
  expect(Object.values(app.store.get().items).filter((item) => !item.off)).toHaveLength(0);
}, waitedTestTimeout * 3);
