// @vitest-environment node
import { expectOk } from '../expectOk';
import { expect, it } from 'vitest';
import { bringIn } from '../../src/app/checklistImport';
import { NOT_IN_PREVIEW } from '../../src/app/actions/importParts';
import { fail, resultValue } from '../../src/domain/result';
import { operationWrite } from './recoveryKit';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { actionData, checklistHost, generalId } from './hostedChecklistFixture';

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
}, 240_000);

it.each(['RegroupDealItems', 'AddDealItems'])('keeps placement work and the full %s refusal', async (command) => {
  const { store, repo } = await checklistHost(2);
  const [first, second] = Object.values(store.get().deals);
  const list = { layer: 'broad' as const, name: '', file: '', fileDate: '' };
  resultValue(await bringIn(store, { ...list, items: [{ text: 'Existing request' }] }));
  const transaction = repo.transaction.bind(repo);
  repo.transaction = async (batch) => {
    const forSecondDeal = batch.writes.some((write) => write.kind === 'item'
      && (write.data as { dealId: string }).dealId === second.id);
    const refused = forSecondDeal && operationWrite(batch, command, 'succeeded');
    if (!refused) return transaction(batch);
    return fail({
      kind: 'failed', message: 'Cannot save placement', cause: 'Storage fixture: accès refusé\nsecond line',
    });
  };
  const imported = resultValue(await bringIn(store, { ...list, items: [
    { text: 'Existing request', section: 'Contracts' }, { text: 'New request' },
  ] }));
  const items = Object.values(store.get().items);
  expect(items.filter((item) => item.dealId === first.id)).toMatchObject(expect.arrayContaining([
    expect.objectContaining({ text: 'Existing request', section: 'Contracts' }),
    expect.objectContaining({ text: 'New request' }),
  ]));
  expect(imported.missed).toEqual([
    { deal: second.name, why: 'Cannot save placement (Storage fixture: accès refusé\nsecond line)' },
  ]);
});

it('gives position guidance only for choices outside the held preview', async () => {
  const app = await checklistHost();
  const { preview } = actionData<Preview>(await app.preview());
  expect(await app.apply(preview, { remove: [3] })).toMatchObject({
    ok: false, error: { kind: 'rejected', message: expect.stringContaining('Item positions run from 0 to 2.') },
  });
  const transaction = app.repo.transaction.bind(app.repo);
  app.repo.transaction = async (batch) => batch.writes.some((write) => write.kind === 'firmList')
    ? fail({ kind: 'rejected', message: NOT_IN_PREVIEW, cause: 'Fixture write refusal' })
    : transaction(batch);
  expect(await app.apply(preview)).toMatchObject({
    ok: false, error: { kind: 'rejected', message: NOT_IN_PREVIEW, cause: 'Fixture write refusal' },
  });
  app.repo.transaction = transaction;
  expectOk(await app.apply(preview));
});
