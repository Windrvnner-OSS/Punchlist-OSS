import { processDeadlines } from '../setup/processDeadlines';
import { expect, test, vi } from 'vitest';
import { ChecklistStanding } from '../../src/app/actions/checklistStanding';
import { GetFinding, ListFindings } from '../../src/app/actions/readFindings';
import { CreateFinding } from '../../src/app/commands/findings';
import { CreateQuestion } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dealFindings, dealQuestions, groupedFindings } from '../../src/app/state';
import { render } from '../../src/cli/output';
import { Item, itemId as checklistItemId } from '../../src/domain/checklist';
import { ok, resultValue } from '../../src/domain/result';
import { emptyDeal, freshStore, largeDeal, make } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

test('finding and checklist reads show the asked marks and stored headings at deal scale', async () => {
  const made = make();
  const dealId = await largeDeal(made);
  const { store } = made;
  const state = store.get();
  const [finding] = groupedFindings(state, dealId).findings;
  const itemId = checklistItemId(dealId, 'Credit agreement');
  const section = 'Financing';
  const subsection = ' Debt ';
  state.items[itemId] = Item.parse({
    id: itemId, dealId, text: 'Credit agreement', section, subsection,
    rev: 0, createdAt: finding.createdAt, updatedAt: finding.updatedAt,
  });
  finding.itemId = itemId;
  store.services.ai.checklist = async () => ok([
    { id: itemId, text: 'Credit agreement', result: 'finding', findingId: finding.id, docs: [] },
  ]);
  const [early, middle, late] = dealQuestions(state, dealId).slice(-3);
  late.linkedItem = { id: itemId };
  middle.linkedFinding = finding.id;
  early.linkedFinding = finding.id;
  early.linkedItem = { id: itemId };
  early.status = 'answered';
  const asked = [early, middle, late].map(({ id, n, status }) => ({ id, number: n, status }));

  const listed = resultValue(await ListFindings.run(store, { deal: dealId }));
  expect(listed.items.find(({ id }) => id === finding.id)).toMatchObject({ asked });
  expect(listed.items.find(({ id }) => id !== finding.id)).toMatchObject({ asked: [] });
  expect(resultValue(await GetFinding.run(store, { deal: dealId, finding: finding.id }))).toMatchObject({ asked });
  const standing = resultValue(await ChecklistStanding.run(store, { dealId }));
  expect(standing.items.find(({ id }) => id === itemId)).toMatchObject({ section, subsection, asked });

  state.items[itemId].off = true;
  const off = resultValue(await ChecklistStanding.run(store, { dealId, filter: 'off' }));
  expect(off.items).toMatchObject([{ id: itemId, section, subsection, asked: [asked[0], asked[2]] }]);
});

test('cold finding reads include questions linked through the checklist row', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  const { store } = made;
  const title = 'Credit agreement';
  resultValue(await store.dispatch(CreateFinding, { dealId, title, workstream: 'Legal' }));
  const [finding] = dealFindings(store.get(), dealId);
  const itemId = checklistItemId(dealId, title);
  store.services.ai.checklist = async () => ok([
    { id: itemId, text: title, result: 'finding', findingId: finding.id, docs: [] },
  ]);
  await store.refreshChecklist(dealId);
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'Is it signed?', linkedItem: itemId }));
  const [question] = dealQuestions(store.get(), dealId);
  const asked = [{ id: question.id, number: question.n, status: question.status }];

  const coldDetail = await freshStore(store, dealId);
  const detail = resultValue(await GetFinding.run(coldDetail, { deal: dealId, finding: finding.id }));
  expect(detail).toMatchObject({ asked });
  const coldList = await freshStore(store, dealId);
  const list = resultValue(await ListFindings.run(coldList, { deal: dealId }));
  expect(list.items).toMatchObject([{ id: finding.id, asked }]);
});

test('add deals, questions and findings return the identities of the records actually created', async () => {
  const { store } = make();
  await store.boot();
  const session = createCatalogSession(store);
  const add = async (command: string, name: string, input: object) => {
    const outcome = await session.dispatch({ name, input });
    const data = JSON.parse(render(command, null, outcome, 'json').text).data;
    expect(data).toMatchObject({ opId: expect.any(String), undo: { command: 'undo', handle: data.opId } });
    return data;
  };
  const deal = Object.values(store.get().deals);
  const created = await add('add deals', 'CreateDeal', { name: 'New', folders: [] });
  const dealId = Object.keys(store.get().deals).find((id) => !deal.some((previous) => previous.id === id))!;
  expect(created.id).toBe(dealId);
  const question = await add('add questions', 'CreateQuestion', { dealId, text: 'When does the contract end?' });
  const [savedQuestion] = dealQuestions(store.get(), dealId);
  expect(question).toMatchObject({ id: savedQuestion.id, number: savedQuestion.n });
  const finding = await add('add findings', 'CreateFinding', { dealId, title: 'Term', workstream: 'Legal' });
  expect(finding.id).toBe(dealFindings(store.get(), dealId)[0].id);
  expect(finding).not.toHaveProperty('number');
});
