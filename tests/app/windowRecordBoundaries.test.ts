// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { CreateFinding, EditFinding } from '../../src/app/commands/findings';
import { CreateQuestion } from '../../src/app/commands/questions';
import { windowCatalog } from '../../src/app/windowCatalog';
import { ok, resultValue } from '../../src/domain/result';
import type { ChecklistRow } from '../../src/ports';
import { beforeCommit } from '../desktop/dispatchCatalogFixture';
import { gate } from '../fixtures/gate';
import { deal, make } from './conversationsKit';
import { boundaries, crossBoundary } from './windowBoundaryFixture';

test.each(boundaries)('refuses a queued finding edit after %s', async (change) => {
  const { store, repo } = make();
  const entered = gate<void>();
  const release = gate<void>();
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateFinding, { dealId, title: 'Original', workstream: 'Legal' }));
    const [findingId] = Object.keys(store.get().findings);
    const base = { title: 'Original', workstream: 'Legal', body: [] };
    beforeCommit(repo, 'EditFinding', async () => {
      entered.resolve();
      await release.promise;
    });
    const first = store.dispatch(EditFinding, { dealId, findingId, ...base, title: 'First edit' });
    await entered.promise;
    const targets = vi.spyOn(EditFinding, 'targets');
    const request = windowCatalog(store).dispatch({
      name: 'EditFinding', input: { dealId, findingId, ...base, title: 'Late edit', base },
    });
    await vi.waitFor(() => expect(targets).toHaveBeenCalled());
    const restore = crossBoundary(store, change);
    try {
      release.resolve();
      resultValue(await first);
      const result = await request;
      expect(result).toMatchObject({ ok: false, error: {
        message: { retirement: 'Catalog session is no longer available', 'actor change': 'Sign-in changed',
          'sign-out': 'Signed out' }[change],
      } });
      expect(store.get().findings[findingId].title).toBe('First edit');
    } finally {
      restore();
      targets.mockRestore();
    }
  } finally {
    release.resolve();
    await store.quiesce();
  }
});

test.each(boundaries)('Close Settled leaves the reviewed questions open after %s during refresh', async (change) => {
  const { store, repo } = make();
  const entered = gate<void>();
  const release = gate<void>();
  try {
    const dealId = await deal(store);
    resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What was signed?' }));
    const [question] = Object.values(store.get().questions);
    resultValue(await repo.transaction({ writes: [{
      kind: 'question', id: question.id, expectedRev: question.rev,
      data: { ...question, linkedItem: { id: question.id } },
    }] }));
    await store.retryDeal(dealId);
    const row: ChecklistRow = {
      id: question.id, text: question.text, result: 'satisfied', docs: [],
      sources: [{ docId: 'report', doc: 'Report.pdf', loc: 'p. 1' }],
    };
    store.services.ai.checklist = async () => ok([row]);
    store.ui({ dialog: { kind: 'closeSettled', dealId } });
    const catalog = windowCatalog(store);
    const review = resultValue(await catalog.dispatch({ name: 'ReviewCloseSettled', input: { dealId } }));
    if (review.kind !== 'closeSettledReview') throw new Error('Expected a Close Settled review');
    store.services.ai.checklist = async () => {
      entered.resolve();
      await release.promise;
      return ok([row]);
    };
    const closing = catalog.dispatch({
      name: 'SubmitCloseSettled', input: { receipt: review.receipt, questionIds: [question.id] },
    });
    await entered.promise;
    const restore = crossBoundary(store, change);
    try {
      release.resolve();
      expect(await closing).toMatchObject({ ok: false });
      expect(store.get().questions[question.id].status).toBe('open');
    } finally {
      restore();
    }
  } finally {
    release.resolve();
    await store.quiesce();
  }
});
