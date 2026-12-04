// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { prepareUnresolved, selectUnresolved, submitUnresolved } from '../../src/app/addUnresolved';
import { AddUnresolved } from '../../src/app/commands/addUnresolved';
import { CreateFinding, EditFinding } from '../../src/app/commands/findings';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { linkApproval, type ApprovedLinks } from '../../src/app/unresolvedLinks';
import { itemId } from '../../src/domain/checklist';
import { fail, ok } from '../../src/domain/result';
import { ELSEWHERE } from '../adapters/memRepo';
import { val } from '../backend/reviewKit';
import { ITEMS } from '../fixtures/pastedList';
import { deal, make } from './importKit';

const base = 'Certificate renewal lender compliance';
const alphaTitle = `${base} Alpha`;
const betaTitle = `${base} Beta`;

async function previewOf(store: ReturnType<typeof make>['store'], dealId: string, approved?: ApprovedLinks) {
  return val((await prepareUnresolved(store, dealId, undefined, approved))!);
}

async function fixture(partial: boolean) {
  const { store, repo } = make();
  const dealId = await deal(store);
  store.services.ai.checklist = async () => ok(ITEMS.map(({ t }) => ({
    id: itemId(dealId, t), text: t, result: 'gap', docs: [],
  })));
  store.services.ai.phrase = async ({ items }) => ok(items.map(({ what }) =>
    partial && what !== alphaTitle ? null : `Please document this requirement: ${what}.`));
  // these tests are about approved links, not the check: the model confirms every candidate
  store.services.ai.covers = async ({ checks }) => ok(checks.map(() => true));
  val(await store.dispatch(CreateFinding, { dealId, title: betaTitle, workstream: 'Legal' }));
  val(await store.dispatch(CreateFinding, { dealId, title: alphaTitle, workstream: 'Legal' }));
  val(await store.dispatch(CreateQuestion, { dealId, text: base }));
  const initial = await previewOf(store, dealId);
  const link = initial.links.find((suggestion) => suggestion.point.what === alphaTitle)!;
  expect(link.q.text).toBe(base);
  const approved = new Map([[link.point.key, linkApproval(link)]]);
  return { store, repo, dealId, link, approved };
}

it.each([false, true])('keeps the approved pair through a new recommendation (partial=%s)', async (partial) => {
  const { store, dealId, link, approved } = await fixture(partial);
  val(await store.dispatch(CreateQuestion, { dealId, text: alphaTitle }));
  const preview = await previewOf(store, dealId, approved);
  expect(preview.links.find(({ q }) => q.id === link.q.id)?.point.what).toBe(alphaTitle);
  const picked = selectUnresolved(preview, new Set(), approved);
  expect(picked.links.map(({ point, q }) => [point.what, q.id])).toEqual([[alphaTitle, link.q.id]]);
  expect(picked.points.some((point) => point.what === alphaTitle)).toBe(false);
  expect(picked.points.some((point) => point.what === betaTitle)).toBe(!partial);
  expect(await submitUnresolved(store, dealId, picked)).toEqual({ kind: 'added', opId: expect.any(String) });
  expect(store.get().questions[link.q.id].linkedFinding).toBe(link.point.findingId);
});

it('offers the draft again when the previously approved question gets an answer', async () => {
  const { store, dealId, link, approved } = await fixture(false);
  val(await store.dispatch(SetResponse, { dealId, questionId: link.q.id, response: 'Renewal review is ongoing.' }));
  const preview = await previewOf(store, dealId, approved);
  const picked = selectUnresolved(preview, new Set(), approved);
  expect(picked.links).toEqual([]);
  expect(picked.points.some((point) => point.what === alphaTitle)).toBe(true);
  expect(selectUnresolved(preview, new Set([link.point.key]), approved).points).not.toContainEqual(
    expect.objectContaining({ what: alphaTitle }),
  );
});

it('refuses the approved link at the write boundary when another PC rewrites the finding', async () => {
  const { store, repo, dealId, link } = await fixture(false);
  const findingId = link.point.findingId!;
  const title = 'Escrow account beneficiary and payment directions';
  repo.peer.change('finding', findingId, { ...store.get().findings[findingId], title }, ELSEWHERE);
  val(await repo.sync());
  await vi.waitFor(() => expect(store.get().findings[findingId].title).toBe(title));
  const result = await store.dispatch(AddUnresolved, {
    dealId, add: [],
    link: [{ questionId: link.q.id, linkedFinding: findingId, approval: linkApproval(link).fingerprint }],
  });
  expect(result.ok).toBe(false);
  expect(!result.ok && result.error).toMatchObject({ kind: 'rejected', reason: 'linkChanged' });
  expect(store.get().questions[link.q.id].linkedFinding).toBeUndefined();
});

const COVENANTS = ['Debt service coverage', 'Leverage', 'Reserve funding', 'Insurance', 'Permits', 'Title', 'Offtake'];

/** A deal at working size: 126 more findings across workstreams and 40 more open questions around the approved pair. */
async function crowd(store: ReturnType<typeof make>['store'], dealId: string) {
  for (let n = 0; n < 126; n++) {
    const title = `${COVENANTS[n % COVENANTS.length]} requirement ${n} lacks supporting schedule`;
    val(await store.dispatch(CreateFinding, { dealId, title, workstream: n % 2 ? 'Legal' : 'Financial' }));
  }
  for (let n = 0; n < 40; n++) {
    const text = `Please confirm the ${COVENANTS[n % 7]} terms, item ${n}`;
    val(await store.dispatch(CreateQuestion, { dealId, text }));
  }
}

it('refuses the approved link when another PC rewrites the finding between plan and commit', async () => {
  const { store, repo, dealId, link } = await fixture(false);
  await crowd(store, dealId);
  const findingId = link.point.findingId!;
  const title = 'Escrow account beneficiary and payment directions';
  const commit = repo.transaction.bind(repo);
  let edited = false;
  vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
    // the plan has read the finding and the question; the peer's edit arrives just before the write
    if (!edited && tx.writes.some((write) => write.kind === 'question')) {
      edited = true;
      repo.peer.change('finding', findingId, { ...store.get().findings[findingId], title }, ELSEWHERE);
      val(await repo.sync());
    }
    return commit(tx);
  });
  const result = await store.dispatch(AddUnresolved, {
    dealId, add: [],
    link: [{ questionId: link.q.id, linkedFinding: findingId, approval: linkApproval(link).fingerprint }],
  });
  expect(edited).toBe(true);
  expect(result.ok).toBe(false);
  expect(store.get().questions[link.q.id].linkedFinding).toBeUndefined();
});

it('asks for each point by the id of its record: a gap by its item, a finding by the finding (#1162)', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const text = ITEMS[0].t;
  store.services.ai.checklist = async () => ok([{ id: itemId(dealId, text), text, result: 'gap', docs: [] }]);
  const asked: unknown[] = [];
  store.services.ai.phrase = async ({ items }) => (asked.push(...items), ok(items.map(() => 'Please send it.')));
  val(await store.dispatch(CreateFinding, { dealId, title: alphaTitle, workstream: 'Legal' }));
  const finding = Object.values(store.get().findings).find((f) => f.title === alphaTitle)!;
  await previewOf(store, dealId);
  expect(asked).toEqual([
    { kind: 'finding', id: finding.id, what: alphaTitle, need: '' },
    { kind: 'gap', id: itemId(dealId, text), what: text, need: '' },
  ]);
});

it('restores exact choices in a new window after a refused Apply', async () => {
  const { store, dealId, link, approved } = await fixture(false);
  const local = store.services.local;
  const keeper = await import('../../src/app/keptText');
  keeper.initializeKeptText(local);
  const { windowCatalog } = await import('../../src/app/windowCatalog');
  const preview = await previewOf(store, dealId, approved);
  const off = preview.points.map(({ key }) => key);
  const chosen = selectUnresolved(preview, new Set(off), approved);
  const checkpoint = { name: 'KeepUnresolvedChoices' as const, input: { dealId, off, linked: [...approved] } };
  expect(await windowCatalog(store).dispatch(checkpoint)).toMatchObject({ ok: true });
  const before = structuredClone(store.get().questions);
  const checklist = store.services.ai.checklist;
  store.services.ai.checklist = async () => fail({ kind: 'unreachable', message: 'Checklist unavailable' });
  expect(await submitUnresolved(store, dealId, chosen)).toMatchObject({ kind: 'failed' });
  expect(store.get().questions).toEqual(before);
  store.services.ai.checklist = checklist;
  expect(keeper.flushKeptDrafts()).toBe(true);

  vi.resetModules();
  const reopened = await import('../../src/app/keptText');
  reopened.initializeKeptText(local);
  const { unresolvedChoices } = await import('../../src/app/addUnresolvedChoices');
  const { Store } = await import('../../src/app/store');
  const fresh = new Store(store.services);
  await fresh.boot();
  await fresh.loadDeal(dealId);
  const choices = unresolvedChoices(dealId);
  expect(choices).toEqual({ off: new Set(off), linked: approved });
  expect(unresolvedChoices('another deal').linked.size).toBe(0);
  const restored = await previewOf(fresh, dealId, choices.linked);
  const selected = selectUnresolved(restored, choices.off, choices.linked);
  expect(selected.points).toEqual([]);
  expect(selected.links.map(({ q }) => q.id)).toEqual([link.q.id]);
  val(await fresh.dispatch(EditFinding, {
    dealId, findingId: link.point.findingId!, title: 'Escrow payment instructions', workstream: 'Legal', body: [],
  }));
  expect(await submitUnresolved(fresh, dealId, selected)).toMatchObject({
    kind: 'changed', invalidLinks: new Set([link.point.key]),
  });
  expect(fresh.get().questions).toEqual(before);
});
