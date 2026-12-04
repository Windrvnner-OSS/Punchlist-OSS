// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { AcceptDraft } from '../../src/app/commands/drafts';
import { CreateFinding } from '../../src/app/commands/findings';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { shownDraftBase } from '../../src/app/draftAcceptanceBase';
import { windowCatalog } from '../../src/app/windowCatalog';
import { Operation } from '../../src/domain/model';
import { derivedId } from '../../src/domain/derivedId';
import { ok, resultValue } from '../../src/domain/result';
import { ELSEWHERE } from '../adapters/memRepo';
import { beforeCommit } from '../desktop/dispatchCatalogFixture';
import { gate } from '../fixtures/gate';
import { deal, make } from './conversationsKit';

async function readyDraft(linked = false) {
  const env = make({ ai: { draft: async () => ok({ status: 'found', text: 'Original draft', sources: [] }) } });
  const { store } = env;
  const dealId = await deal(store);
  if (linked) resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Original', workstream: 'Legal' }));
  const [findingId] = Object.keys(store.get().findings);
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What was signed?', linkedFinding: findingId }));
  const [questionId] = Object.keys(store.get().questions);
  const input = { dealId, questionId };
  if (linked) resultValue(await store.dispatch(SetResponse, { ...input, response: 'Prior response' }));
  const catalog = windowCatalog(store);
  const started = resultValue(await catalog.dispatch({ name: 'RequestQuestionDraft', input }));
  if (started.kind !== 'command') throw new Error('Expected a draft request');
  await store.settled(started.opId);
  const question = store.get().questions[questionId];
  const base = shownDraftBase(store.get(), question);
  if (!base) throw new Error('Expected a ready draft');
  return { ...env, input, findingId, catalog, base };
}

test('a queued plain acceptance refuses when a peer installs a newer ready draft', async () => {
  const { store, repo, input, catalog, base } = await readyDraft();
  const { questionId } = input;
  const entered = gate<void>();
  const release = gate<void>();
  try {
    beforeCommit(repo, 'SetResponse', async () => {
      entered.resolve();
      await release.promise;
    });
    const writing = store.dispatch(SetResponse, { ...input, response: 'Concurrent response' });
    await entered.promise;
    const targets = vi.spyOn(AcceptDraft, 'targets');
    const accepting = catalog.dispatch({ name: 'AcceptDraft', input, base });
    await vi.waitFor(() => expect(targets).toHaveBeenCalled());
    const newer = { ...base.draft, text: 'Newer unseen draft', opId: derivedId('op', ['peer-draft']) };
    repo.peer.change('question', questionId, { ...store.get().questions[questionId], draft: newer }, ELSEWHERE);
    await repo.sync();
    await vi.waitFor(() => expect(store.get().questions[questionId].draft).toEqual(newer));
    release.resolve();
    expect(await writing).toMatchObject({ ok: false });
    expect(resultValue(await accepting)).toMatchObject({ kind: 'draftAcceptanceRefused', refusal: 'responseChanged' });
    expect(store.get().questions[questionId]).toMatchObject({ response: '', draft: newer });
  } finally {
    release.resolve();
    await store.quiesce();
  }
});

test('a peer finding edit during the response save leaves the draft unused', async () => {
  const { store, repo, input, findingId, catalog, base } = await readyDraft(true);
  try {
    beforeCommit(repo, 'SetResponse', async () => {
      const finding = store.get().findings[findingId];
      repo.peer.change('finding', findingId, { ...finding, title: 'Peer edit' }, ELSEWHERE);
      await repo.sync();
      await vi.waitFor(() => expect(store.get().findings[findingId].title).toBe('Peer edit'));
    });
    const typed = '  Exact typed response  ';
    const result = resultValue(await catalog.dispatch({
      name: 'AcceptDraft', base, input: { ...input, replacement: { typed, over: base.response } },
    }));
    expect(result).toMatchObject({ kind: 'draftAcceptanceRefused', refusal: 'refused' });
    expect(store.get().questions[input.questionId]).toMatchObject({ response: typed, draft: base.draft });
    expect(store.get().findings[findingId].title).toBe('Peer edit');
  } finally {
    await store.quiesce();
  }
});

test('a peer question edit after the response is durable ' +
  'leaves the newer record and ready draft in place', async () => {
  const { store, repo, input, catalog, base } = await readyDraft();
  const { questionId } = input;
  const transact = repo.transaction.bind(repo);
  const typed = '  Exact typed response  ';
  let acknowledged = false;
  vi.spyOn(repo, 'transaction').mockImplementation(async (transaction) => {
    const result = await transact(transaction);
    const [write] = transaction.writes;
    if (acknowledged || !result.ok || transaction.writes.length !== 1 || write.kind !== 'op') return result;
    const op = Operation.safeParse(write.data);
    if (!op.success || op.data.command !== 'SetResponse' || op.data.state !== 'succeeded') return result;
    acknowledged = true;
    const saved = store.get().questions[questionId];
    expect(saved.response).toBe(typed);
    repo.peer.change('question', questionId, { ...saved, askedBy: 'Peer organization' }, ELSEWHERE);
    await repo.sync();
    await vi.waitFor(() => expect(store.get().questions[questionId].askedBy).toBe('Peer organization'));
    return result;
  });
  try {
    const accepted = resultValue(await catalog.dispatch({
      name: 'AcceptDraft', base, input: { ...input, replacement: { typed, over: base.response } },
    }));
    expect(acknowledged).toBe(true);
    expect(accepted).toMatchObject({ kind: 'draftAcceptanceRefused', refusal: 'refused' });
    expect(store.get().questions[questionId]).toMatchObject({
      response: typed, draft: base.draft, askedBy: 'Peer organization',
    });
  } finally {
    await store.quiesce();
  }
});
