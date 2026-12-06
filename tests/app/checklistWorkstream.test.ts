import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { ApplyUnresolved, PreviewUnresolved } from '../../src/app/actions/unresolved';
import { changedSinceShown } from '../../src/app/addUnresolved';
import { AddDealItems, RegroupDealItems } from '../../src/app/commands/checklist';
import { EditFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { CreateQuestion } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dealQuestions, initialState, unresolvedTargets } from '../../src/app/state';
import type { Store } from '../../src/app/store';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { run } from '../../src/cli/main';
import { POSITIONALS } from '../../src/cli/positionals';
import { Item, itemId } from '../../src/domain/checklist';
import { WORKSTREAMS } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import type { ChecklistRow } from '../../src/ports';
import { scaleMemoInput } from '../fixtures/memoScale';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { freshStore } from './dealKit';
import { deal, make, sheet } from './importKit';

const text = 'Executed direct agreement and lender consent';
const gap = (id: string, wording = text): ChecklistRow => ({ id, text: wording, result: 'gap', docs: [] });

it('assigns the firm spelling to all 2,000 gaps across the firm sections', () => {
  const state = initialState();
  const { deal } = scaleMemoInput;
  const wordingByItem = portfolioQuestions().slice(0, 2000);
  expect(wordingByItem).toHaveLength(2000);
  const expected = wordingByItem.map((_, index) => WORKSTREAMS[index % WORKSTREAMS.length]);
  state.checklists[deal.id] = wordingByItem.map((wording, index) => {
    const workstream = expected[index];
    const row = gap(itemId(deal.id, wording), wording);
    state.items[row.id] = Item.parse({
      ...row, dealId: deal.id, rev: 0, createdAt: deal.createdAt, updatedAt: deal.updatedAt,
      section: `  ${workstream.toUpperCase().replace('LEGAL', 'LÉGAL')}  `,
    });
    return row;
  });
  expect(unresolvedTargets(state, deal.id).map((point) => point.workstream)).toEqual(expected);
});

it.each([
  ['Legal', 'Tax', 'Tax'],
  ['Legal', 'Transaction tax', 'Legal'],
  ['Legal review', 'Transaction tax', ''],
  [undefined, undefined, ''],
])('uses section %s and subsection %s to get %s', (section, subsection, expected) => {
  const state = initialState();
  const { deal } = scaleMemoInput;
  const row = gap(itemId(deal.id, text));
  state.checklists[deal.id] = [row];
  state.items[row.id] = Item.parse({
    ...row, dealId: deal.id, rev: 0, createdAt: deal.createdAt, updatedAt: deal.updatedAt, section, subsection,
  });
  expect(unresolvedTargets(state, deal.id)[0].workstream).toBe(expected);
  expect(state.items[row.id].section).toBe(section);
});

it('does not use a checklist item from another deal', () => {
  const state = initialState();
  const { deal } = scaleMemoInput;
  const otherDealId = 'd_01HZZZZZZZZZZZZZZZZ0000010';
  const row = gap(itemId(otherDealId, text));
  state.checklists[deal.id] = [row];
  state.items[row.id] = Item.parse({
    ...row, dealId: otherDealId, rev: 0, createdAt: deal.createdAt, updatedAt: deal.updatedAt, section: 'Legal',
  });
  expect(unresolvedTargets(state, deal.id)[0].workstream).toBe('');
});

async function checkedDeal() {
  const { store, repo } = make();
  const dealId = await deal(store);
  resultValue(await store.dispatch(AddDealItems, {
    dealId, items: [{ text, section: 'Financial', from: [{ layer: 'deal', value: '' }] }],
  }));
  const id = itemId(dealId, text);
  store.services.ai.checklist = async () => ok([gap(id)]);
  store.services.ai.phrase = async ({ items }) => ok(items.map(({ what }) => what));
  store.services.ai.covers = async ({ checks }) => ok(checks.map(() => true));
  await store.refreshChecklist(dealId);
  return { store, repo, dealId, id };
}

async function cli(store: Store, ...argv: string[]) {
  const session = createCatalogSession(store);
  let text = '';
  const collect = (chunk: Buffer) => { text += String(chunk); };
  const stdout = new PassThrough().on('data', collect);
  const stderr = new PassThrough().on('data', collect);
  try {
    const code = await run({
      argv, home: '/tmp', rows: TYPED_NAMES, descriptions: session.describe(), positionals: POSITIONALS,
      pageSize: 25, io: { stdin: new PassThrough(), stdout, stderr },
      connect: async () => ok({
        dispatch: session.dispatch,
        stageFile: async () => { throw new Error('No files expected'); },
        confirm: async () => { throw new Error('No confirmation expected'); },
      }),
    });
    expect(code, text).toBe(0);
    return text;
  } finally {
    session.dispose();
  }
}

it('prints a gap workstream in the unresolved preview and add results', async () => {
  const { store, dealId } = await checkedDeal();
  const command = ['add', 'unresolved', '--deal', dealId];
  const shown = await cli(store, ...command, '--preview');
  expect(shown).toContain('"workstream": "Financial"');
  const { points } = JSON.parse(await cli(store, ...command, '--preview', '--format', 'json')).data;
  const applied = await cli(store, ...command, '--points', JSON.stringify(points), '--links', '[]');
  expect(applied).toContain('"workstream": "Financial"');
  expect(dealQuestions(store.get(), dealId)[0].workstream).toBe('Financial');
});

it('rejects an approved link when only the checklist workstream changed', async () => {
  const { store, dealId, id } = await checkedDeal();
  resultValue(await store.dispatch(CreateQuestion, { dealId, text }));
  const preview = resultValue(await PreviewUnresolved.run(store, { dealId }));
  expect(preview.links).toHaveLength(1);
  resultValue(await store.dispatch(RegroupDealItems, { dealId, groups: [{ id, section: 'Legal' }] }));
  expect(await ApplyUnresolved.run(store, { dealId, points: [], links: preview.links }))
    .toEqual({ ok: false, error: changedSinceShown(1) });
  expect(dealQuestions(store.get(), dealId)[0].linkedItem).toBeUndefined();
});

it('refuses to add a previewed gap question after its workstream changes', async () => {
  const { store, dealId, id } = await checkedDeal();
  const { points, links } = resultValue(await PreviewUnresolved.run(store, { dealId }));
  resultValue(await store.dispatch(RegroupDealItems, { dealId, groups: [{ id, section: 'Legal' }] }));
  expect(await ApplyUnresolved.run(store, { dealId, points, links }))
    .toEqual({ ok: false, error: changedSinceShown(1) });
  expect(dealQuestions(store.get(), dealId)).toEqual([]);
});

it('keeps a workstream explicitly left blank when asking from the checklist', async () => {
  const { store, dealId, id } = await checkedDeal();
  const origin = { kind: 'checklist', itemId: id };
  const added = await cli(store, 'add', 'questions', '--deal', dealId, '--text', text,
    '--ask-origin', JSON.stringify(origin), '--workstream=');
  expect(added).toContain('"workstream": ""');
  expect(dealQuestions(store.get(), dealId)[0].workstream).toBe('');
});

it('prints the workstream when asking from a checklist item and lets a reimported log replace it', async () => {
  const { store, dealId, id } = await checkedDeal();
  const question = 'Can you supply the executed direct agreement?';
  const origin = { kind: 'checklist', itemId: id };
  const added = await cli(store, 'add', 'questions', '--deal', dealId, '--text', question,
    '--ask-origin', JSON.stringify(origin));
  expect(added).toContain('"workstream": "Financial"');
  const [saved] = dealQuestions(store.get(), dealId);
  expect(saved.workstream).toBe('Financial');
  for (const workstream of ['Financial', ' Tax ']) {
    const rows = sheet('No.,Question,Submitted by,Workstream', [['1', question, saved.askedBy, workstream]]);
    resultValue(await store.dispatch(ImportQuestions, { dealId, rows }));
  }
  expect(dealQuestions(store.get(), dealId)).toMatchObject([{ id: saved.id, workstream: ' Tax ' }]);
});

it.each(['model blank', 'person blank', 'finding value'])('adds a question with the %s precedence', async (kind) => {
  const { store: original, repo, dealId, id } = await checkedDeal();
  const workstream = kind === 'model blank' ? '' : 'Legal';
  const finding = {
    ...scaleMemoInput.findings[0], dealId, itemId: id, workstream, aiWorkstream: true,
    origin: 'ai', status: 'open',
  };
  resultValue(await repo.transaction({
    writes: [{ kind: 'finding', id: finding.id, data: finding, expectedRev: null }],
    index: { dealId, add: [{ kind: 'finding', id: finding.id }] },
  }));
  const store = await freshStore(original, dealId);
  await store.loadDeal(dealId, { gaps: false });
  await store.refreshChecklist(dealId);
  if (kind === 'person blank') {
    const { title, body } = finding;
    resultValue(await store.dispatch(EditFinding, { dealId, findingId: finding.id, title, body, workstream: '' }));
  }
  const expected = kind === 'model blank' ? 'Financial' : kind === 'person blank' ? '' : 'Legal';
  expect(unresolvedTargets(store.get(), dealId).find((point) => point.kind === 'finding')?.workstream).toBe(expected);
  const origin = { kind: 'finding', findingId: finding.id, itemId: id };
  const added = await cli(store, 'add', 'questions', '--deal', dealId, '--text', text,
    '--ask-origin', JSON.stringify(origin));
  expect(added).toContain(`"workstream": "${expected}"`);
  expect(dealQuestions(store.get(), dealId)[0].workstream).toBe(expected);
});

it.each([[true, 'Legal'], [undefined, '']])(
  'finds the section of a finding that names no item when the model blank flag is %s',
  (aiWorkstream, expected) => {
    const state = initialState();
    const { deal } = scaleMemoInput;
    const finding = {
      ...scaleMemoInput.findings[0], dealId: deal.id, itemId: undefined, workstream: '', aiWorkstream, status: 'open',
    };
    state.findings[finding.id] = finding;
    const row: ChecklistRow = { id: itemId(deal.id, text), text, result: 'finding', findingId: finding.id, docs: [] };
    state.checklists[deal.id] = [row];
    state.items[row.id] = Item.parse({
      ...row, dealId: deal.id, rev: 0, createdAt: deal.createdAt, updatedAt: deal.updatedAt, section: 'Legal',
    });
    const point = unresolvedTargets(state, deal.id).find((target) => target.kind === 'finding');
    expect(point?.workstream).toBe(expected);
  },
);
