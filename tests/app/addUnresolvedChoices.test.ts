import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { prepareUnresolved } from '../../src/app/addUnresolved';
import { AddUnresolved } from '../../src/app/commands/addUnresolved';
import { CreateFinding } from '../../src/app/commands/findings';
import { CreateQuestion } from '../../src/app/commands/questions';
import { linkApproval } from '../../src/app/unresolvedLinks';
import { itemId } from '../../src/domain/checklist';
import { ok } from '../../src/domain/result';
import { ELSEWHERE } from '../adapters/memRepo';
import { val } from '../backend/reviewKit';
import { ITEMS } from '../fixtures/pastedList';
import { deal, make } from './importKit';

vi.setConfig(processDeadlines('testTimeout'));

const base = 'Certificate renewal lender compliance';
const alphaTitle = `${base} Alpha`;
const betaTitle = `${base} Beta`;

async function previewOf(store: ReturnType<typeof make>['store'], dealId: string) {
  return val((await prepareUnresolved(store, dealId))!);
}

async function fixture() {
  const { store, repo } = make();
  const dealId = await deal(store);
  store.services.ai.checklist = async () => ok(ITEMS.map(({ t }) => ({
    id: itemId(dealId, t), text: t, result: 'gap', docs: [],
  })));
  store.services.ai.phrase = async ({ items }) => ok(items.map(({ what }) =>
    `Please document this requirement: ${what}.`));
  store.services.ai.askedAlready = async ({ point, questions }) =>
    ok(point === alphaTitle ? questions.find(({ text }) => text === base)?.id ?? null : null);
  val(await store.dispatch(CreateFinding, { dealId, title: betaTitle, workstream: 'Legal' }));
  val(await store.dispatch(CreateFinding, { dealId, title: alphaTitle, workstream: 'Legal' }));
  val(await store.dispatch(CreateQuestion, { dealId, text: base }));
  const initial = await previewOf(store, dealId);
  const link = initial.links.find((suggestion) => suggestion.point.what === alphaTitle)!;
  expect(link.q.text).toBe(base);
  return { store, repo, dealId, link };
}

it('refuses the approved link at the write boundary when another PC rewrites the finding', async () => {
  const { store, repo, dealId, link } = await fixture();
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
  const { store, repo, dealId, link } = await fixture();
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
