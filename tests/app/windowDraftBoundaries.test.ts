// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { RequestDraft } from '../../src/app/commands/drafts';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { windowCatalog } from '../../src/app/windowCatalog';
import { ok, resultValue } from '../../src/domain/result';
import { beforeCommit } from '../desktop/dispatchCatalogFixture';
import { gate } from '../fixtures/gate';
import { deal, make } from './conversationsKit';
import { boundaries, crossBoundary } from './windowBoundaryFixture';

const reply = () => ok({ status: 'found' as const, text: 'Signed agreement', sources: [] });

test.each(boundaries)('a queued draft start refuses after %s', async (change) => {
  const draft = vi.fn(async () => reply());
  const { store, repo } = make({ ai: { draft } });
  const entered = gate<void>();
  const release = gate<void>();
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What was signed?' }));
    const [questionId] = Object.keys(store.get().questions);
    const input = { dealId, questionId };
    beforeCommit(repo, 'SetResponse', async () => {
      entered.resolve();
      await release.promise;
    });
    const writing = store.dispatch(SetResponse, { ...input, response: 'Saved response' });
    await entered.promise;
    const targets = vi.spyOn(RequestDraft, 'targets');
    const starting = windowCatalog(store).dispatch({ name: 'RequestQuestionDraft', input });
    await vi.waitFor(() => expect(targets).toHaveBeenCalled());
    const restore = crossBoundary(store, change);
    try {
      release.resolve();
      resultValue(await writing);
      expect(await starting).toMatchObject({ ok: false });
      expect(store.get().questions[questionId].draft).toBeUndefined();
      expect(draft).not.toHaveBeenCalled();
    } finally {
      restore();
      targets.mockRestore();
    }
  } finally {
    release.resolve();
    await store.quiesce();
  }
});

test.each(boundaries)('acceptance keeps the first saved text and original draft after %s', async (change) => {
  const { store, repo } = make({ ai: { draft: async () => reply() } });
  const entered = gate<void>();
  const release = gate<void>();
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What was signed?' }));
    const [questionId] = Object.keys(store.get().questions);
    const input = { dealId, questionId };
    resultValue(await store.dispatch(SetResponse, { ...input, response: 'Prior response' }));
    const catalog = windowCatalog(store);
    const started = resultValue(await catalog.dispatch({ name: 'RequestQuestionDraft', input }));
    if (started.kind !== 'command') throw new Error('Expected a draft request');
    await store.settled(started.opId);
    const shown = store.get().questions[questionId];
    if (!shown.draft) throw new Error('Expected a ready draft');
    beforeCommit(repo, 'SetResponse', async () => {
      entered.resolve();
      await release.promise;
    });
    const typed = '  Exact editor text  ';
    const accepting = catalog.dispatch({
      name: 'AcceptDraft', input: { ...input, replacement: { typed, over: shown.response } },
      base: { rev: shown.rev, response: shown.response, draft: shown.draft, linkedFinding: null },
    });
    await entered.promise;
    const restore = crossBoundary(store, change);
    try {
      release.resolve();
      expect(resultValue(await accepting)).toMatchObject({ kind: 'draftAcceptanceRefused', refusal: 'refused' });
      expect(store.get().questions[questionId]).toMatchObject({ response: typed, draft: shown.draft });
    } finally {
      restore();
    }
  } finally {
    release.resolve();
    await store.quiesce();
  }
});
