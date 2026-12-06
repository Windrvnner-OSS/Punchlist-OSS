// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { ApplyQaImport } from '../../src/app/actions/qaImport';
import { ApplyUnresolved, PreviewUnresolved } from '../../src/app/actions/unresolved';
import { AddUnresolved } from '../../src/app/commands/addUnresolved';
import { AddDealItems, RegroupDealItems } from '../../src/app/commands/checklist';
import { CreateDeal } from '../../src/app/commands/deals';
import { EditFinding } from '../../src/app/commands/findings';
import { CreateQuestion } from '../../src/app/commands/questions';
import { describeCatalog } from '../../src/app/catalog';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { initialState, unresolvedTargets } from '../../src/app/state';
import { itemId } from '../../src/domain/checklist';
import { WORKSTREAMS } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import type { ChecklistRow } from '../../src/ports';
import { setup as setupCli } from '../cli/runnerHarness';
import { scaleMemoInput } from '../fixtures/memoScale';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { ELSEWHERE } from '../adapters/memRepo';
import { freshStore, make } from './dealKit';

const { deal, findings: [sample] } = scaleMemoInput;
const text = 'Provide the executed direct agreement with lender consents';
const from = [{ layer: 'deal' as const, value: '' }];
const gap = (id: string, wording = text): ChecklistRow => ({ id, text: wording, result: 'gap', docs: [] });

it('uses the firm spelling across 2,000 checklist gaps and prefers a matching subsection', () => {
  const state = initialState();
  const texts = portfolioQuestions().slice(0, 2000);
  expect(texts).toHaveLength(2000);
  const rows = texts.map((wording) => gap(itemId(deal.id, wording), wording));
  state.checklists[deal.id] = rows;
  const expected = rows.map((row, index) => {
    const section = WORKSTREAMS[index % WORKSTREAMS.length];
    const subsection = index === 0 ? '  légAL ' : 'Not a workstream';
    state.items[row.id] = {
      id: row.id, dealId: deal.id, text: row.text, rev: 1, normV: 1, off: false, from, section, subsection,
      createdAt: deal.createdAt, updatedAt: deal.updatedAt,
    };
    return index === 0 ? 'Legal' : section;
  });
  const actual = unresolvedTargets(state, deal.id).map((point) => point.workstream);
  expect(actual).toHaveLength(expected.length);
  expect(actual.findIndex((workstream, index) => workstream !== expected[index])).toBe(-1);
});

it.each(['Legals', undefined, 'Legal'])('leaves gaps blank for an unmatched, absent or foreign heading (%s)',
  (section) => {
    const state = initialState();
    const row = gap('direct');
    state.checklists[deal.id] = [row];
    state.items[row.id] = {
      id: row.id, dealId: section === 'Legal' ? 'foreign' : deal.id, text, rev: 1, normV: 1, off: false, from, section,
      createdAt: deal.createdAt, updatedAt: deal.updatedAt,
    };
    expect(unresolvedTargets(state, deal.id)[0].workstream).toBe('');
    expect(state.items[row.id].section).toBe(section);
  });

async function checkedDeal() {
  const { store, repo } = make();
  await store.boot();
  resultValue(await store.dispatch(CreateDeal, { name: 'Renewables portfolio', folders: [] }));
  const dealId = Object.keys(store.get().deals)[0];
  await store.loadDeal(dealId);
  const id = itemId(dealId, text);
  resultValue(await store.dispatch(AddDealItems, { dealId, items: [{ text, from, section: 'Financial' }] }));
  store.services.ai.checklist = async () => ok([gap(id)]);
  store.services.ai.phrase = async ({ items }) => ok(items.map(({ what }) => what));
  await store.refreshChecklist(dealId);
  return { store, repo, dealId, id };
}

it.each([
  [true, '', 'Financial'],
  [undefined, '', ''],
  [true, 'Insurance', 'Insurance'],
] as const)('uses the check row for a finding without an item (%s, %s)', async (aiWorkstream, workstream, expected) => {
  const { store: original, repo, dealId, id } = await checkedDeal();
  const { store, finding } = await checkedFinding(original, repo, dealId, id, aiWorkstream ? workstream : 'Tax', true);
  if (!aiWorkstream) {
    await store.loadDeal(dealId);
    resultValue(await store.dispatch(EditFinding, {
      dealId, findingId: finding.id, workstream: '', title: finding.title, body: finding.body,
    }));
    expect(store.get().findings[finding.id].aiWorkstream).toBeUndefined();
  }
  const preview = resultValue(await PreviewUnresolved.run(store, { dealId }));
  expect(preview.points).toMatchObject([{ kind: 'finding', workstream: expected }]);
  for (const origin of [
    { kind: 'finding', findingId: finding.id, itemId: id },
    { kind: 'checklist', findingId: finding.id, itemId: id },
  ] as const) {
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: origin.kind, askOrigin: origin }));
    expect(Object.values(store.get().questions).find((q) => q.text === origin.kind)?.workstream).toBe(expected);
  }
});

async function checkedFinding(
  original: Awaited<ReturnType<typeof checkedDeal>>['store'], repo: ReturnType<typeof make>['repo'], dealId: string,
  id: string, workstream: string, aiWorkstream?: boolean,
) {
  const finding = { ...sample, dealId, title: text, itemId: undefined, status: 'open', workstream, aiWorkstream };
  resultValue(await repo.transaction({
    writes: [{ kind: 'finding', id: finding.id, data: finding, expectedRev: null }],
    index: { dealId, add: [{ kind: 'finding', id: finding.id }] },
  }));
  const store = await freshStore(original, dealId);
  store.services.ai.checklist = async () => ok([{ ...gap(id), result: 'finding', findingId: finding.id }]);
  return { store, finding };
}

function checklistCli(store: Awaited<ReturnType<typeof checkedDeal>>['store']) {
  const session = createCatalogSession(store);
  const cli = setupCli({ descriptions: describeCatalog(), rows: TYPED_NAMES, reply: session.dispatch });
  return { ...cli, session, takeOutput: () => cli.out.splice(0).join('') };
}

it('prints the workstream when adding a previewed gap question', async () => {
  const { store } = await checkedDeal();
  const { go, takeOutput, session } = checklistCli(store);
  expect(await go('add', 'unresolved', '--preview', '--deal', '1', '--format', 'json')).toBe(0);
  const { points, links } = JSON.parse(takeOutput()).data;
  expect(await go('add', 'unresolved', '--points', JSON.stringify(points), '--links', JSON.stringify(links),
    '--deal', '1')).toBe(3);
  const asked = takeOutput();
  expect(asked).toContain('"Financial"');
  const receipt = /--approve (\S+)/.exec(asked)![1].replace(/[^\w-].*$/, '');
  resultValue(await session.confirm(receipt, { kind: 'approve' }));
  expect(Object.values(store.get().questions)).toMatchObject([{ workstream: 'Financial' }]);
  session.dispose();
});

it('refuses a previewed link after only the section workstream changes', async () => {
  const { store, dealId, id } = await checkedDeal();
  resultValue(await store.dispatch(CreateQuestion, { dealId, text }));
  store.services.ai.askedAlready = async ({ questions }) => ok(questions[0]?.id ?? null);
  const preview = resultValue(await PreviewUnresolved.run(store, { dealId }));
  expect(preview.links).toHaveLength(1);
  resultValue(await store.dispatch(RegroupDealItems, { dealId, groups: [{ id, section: 'Legal' }] }));
  expect(await ApplyUnresolved.run(store, { dealId, ...preview })).toMatchObject({
    ok: false, error: { message: '1 question changed since, so nothing was added' },
  });
});

it('refuses an approved finding link when its check row’s item is regrouped during the write', async () => {
  const { store: original, repo, dealId, id } = await checkedDeal();
  const { store } = await checkedFinding(original, repo, dealId, id, '', true);
  await store.loadDeal(dealId);
  resultValue(await store.dispatch(CreateQuestion, { dealId, text }));
  store.services.ai.askedAlready = async ({ questions }) => ok(questions[0]?.id ?? null);
  const preview = resultValue(await PreviewUnresolved.run(store, { dealId }));
  expect(preview.links).toHaveLength(1);
  const commit = repo.transaction.bind(repo);
  let regrouped = false;
  const writes = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
    if (!regrouped && tx.writes.some((write) => write.kind === 'question')) {
      regrouped = true;
      repo.peer.change('item', id, { ...store.get().items[id], section: 'Legal' }, ELSEWHERE);
      resultValue(await repo.sync());
    }
    return commit(tx);
  });
  try {
    expect((await ApplyUnresolved.run(store, { dealId, ...preview })).ok).toBe(false);
    expect(regrouped).toBe(true);
    expect(Object.values(store.get().questions)[0].linkedFinding).toBeUndefined();
  } finally {
    writes.mockRestore();
  }
});

it('prints the inherited workstream and takes a differing workstream from a re-imported log', async () => {
  const { store, dealId, id } = await checkedDeal();
  const { go, takeOutput, session } = checklistCli(store);
  expect(await go('add', 'unresolved', '--preview', '--deal', '1')).toBe(0);
  expect(takeOutput()).toContain('"workstream": "Financial"');
  const origin = JSON.stringify({ kind: 'checklist', itemId: id });
  expect(await go('add', 'questions', '--text', text, '--ask-origin', origin, '--deal', '1')).toBe(0);
  expect(takeOutput()).toContain('"workstream": "Financial"');
  const [question] = Object.values(store.get().questions);
  expect(question.workstream).toBe('Financial');
  const { n, askedBy, received, priority, response, respondedBy, responded, status } = question;
  const row = { n, text, askedBy, received, priority, response, respondedBy, responded, status };
  for (const workstream of [question.workstream, 'External Financing']) {
    const importRequest = { name: ApplyQaImport.name, input: { dealId, rows: [{ ...row, workstream }] } };
    const pending = resultValue(await session.dispatch(importRequest));
    if (pending.kind !== 'confirmation') throw new Error('Expected confirmation');
    resultValue(await session.confirm(pending.receipt, { kind: 'approve' }));
  }
  expect(store.get().questions[question.id]).toMatchObject({ workstream: 'External Financing', linkedItem: { id } });
  session.dispose();
});

it('refuses a new question whose workstream changed after it was previewed, even inside the command', async () => {
  const { store, dealId, id } = await checkedDeal();
  resultValue(await store.dispatch(RegroupDealItems, { dealId, groups: [{ id, section: 'Legal' }] }));
  const result = await store.dispatch(AddUnresolved, {
    dealId, link: [], add: [{ text, workstream: 'Financial', linkedItem: id }],
  });
  expect(result).toMatchObject({ ok: false, error: { reason: 'linkChanged' } });
  expect(Object.values(store.get().questions)).toHaveLength(0);
});

it('refuses to add a previewed gap question after its workstream changes before the apply', async () => {
  const { store, dealId, id } = await checkedDeal();
  const preview = resultValue(await PreviewUnresolved.run(store, { dealId }));
  expect(preview.points[0].workstream).toBe('Financial');
  resultValue(await store.dispatch(RegroupDealItems, { dealId, groups: [{ id, section: 'Legal' }] }));
  const applied = await ApplyUnresolved.run(store, { dealId, ...preview });
  expect(applied.ok).toBe(false);
  expect(Object.values(store.get().questions)).toHaveLength(0);
});
