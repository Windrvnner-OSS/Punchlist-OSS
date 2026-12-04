// @vitest-environment node
import { beforeAll, expect, test, vi } from 'vitest';
import { CreateFinding } from '../../src/app/commands/findings';
import { initializeKeptText } from '../../src/app/keptText';
import { MemoryLocal } from '../../src/adapters/local';
import { windowCatalog } from '../../src/app/windowCatalog';
import { resultValue } from '../../src/domain/result';
import { beforeCommit } from '../desktop/dispatchCatalogFixture';
import { gate } from '../fixtures/gate';
import { deal, make } from './conversationsKit';

beforeAll(() => initializeKeptText(new MemoryLocal()));

async function findingWorld() {
  const world = make();
  const drafts = await import('../../src/app/findingDrafts');
  const dealId = await deal(world.store);
  return { ...world, ...drafts, dealId };
}

test.each([false, true])('finding edit preserves newer typing with a stale base of %s', async (stale) => {
  const { store, repo, dealId, editDrafts, saveFindingEdit } = await findingWorld();
  try {
    const base = { title: 'Original', workstream: 'Legal', body: ['Original body'] };
    resultValue(await store.dispatch(CreateFinding, { dealId, ...base }));
    const [finding] = Object.values(store.get().findings);
    const sent = { title: 'Submitted', ws: base.workstream, body: 'Saved body', base };
    if (stale) sent.base = { ...base, title: 'Previous title' };
    const release = gate<void>();
    const started = gate<void>();
    beforeCommit(repo, 'EditFinding', async () => {
      started.resolve();
      await release.promise;
    });
    const dispatch = vi.spyOn(windowCatalog(store), 'dispatch');
    editDrafts.set(finding.id, sent);
    const saving = saveFindingEdit(store, finding, sent, () => false);
    if (!stale) await started.promise;
    const typed = { ...sent, body: '  Newer exact text  ' };
    editDrafts.set(finding.id, typed);
    release.resolve();
    const outcome = await saving;
    expect(dispatch).toHaveBeenCalledWith({
      name: 'EditFinding', input: { dealId, findingId: finding.id, title: sent.title,
        workstream: sent.ws, body: ['Saved body'], base: sent.base },
    });
    expect(editDrafts.get(finding.id)).toEqual({ ...typed, base: stale ? sent.base :
      { title: sent.title, workstream: sent.ws, body: ['Saved body'] } });
    expect(outcome === null).toBe(!stale);
  } finally {
    await store.quiesce();
  }
});

test('new finding hands newer typing to the record it created', async () => {
  const { store, repo, dealId, editDrafts, newFindingDrafts, saveNewFinding } = await findingWorld();
  try {
    const submitted = { title: 'Submitted', ws: 'Legal', body: 'Original body' };
    const release = gate<void>();
    const started = gate<void>();
    beforeCommit(repo, 'CreateFinding', async () => {
      started.resolve();
      await release.promise;
    });
    const dispatch = vi.spyOn(windowCatalog(store), 'dispatch');
    newFindingDrafts.set(dealId, submitted);
    const saving = saveNewFinding(store, dealId, submitted, () => false);
    await started.promise;
    const latest = { ...submitted, title: 'Newer title' };
    newFindingDrafts.set(dealId, latest);
    release.resolve();
    const made = await saving;
    expect(dispatch).toHaveBeenCalledWith({
      name: 'CreateFinding',
      input: { dealId, title: submitted.title, workstream: submitted.ws, body: ['Original body'] },
    });
    expect(made?.title).toBe(submitted.title);
    expect(editDrafts.get(made!.id)).toEqual({
      ...latest, base: { title: submitted.title, workstream: submitted.ws, body: ['Original body'] },
    });
    expect(newFindingDrafts.has(dealId)).toBe(false);
  } finally {
    await store.quiesce();
  }
});

test('answer cards settle only the submitted snapshot', async () => {
  const { store, repo, dealId, editDrafts } = await findingWorld();
  try {
    const { answerCardDraft, saveAnswerFinding, saveAnswerQuestion } = await import('../../src/app/answerDrafts');
    const start = { text: 'Submitted', ws: 'Legal' };
    const draft = answerCardDraft(new Map(), 'reply', start);
    const sources = [{ docId: 'license', doc: 'License.pdf', loc: 'p. 2' }];
    const release = gate<void>();
    const started = gate<void>();
    beforeCommit(repo, 'CreateFinding', async () => {
      started.resolve();
      await release.promise;
    });
    const dispatch = vi.spyOn(windowCatalog(store), 'dispatch');
    const saving = saveAnswerFinding(store, {
      dealId, text: 'See [1].', sources, draft, sent: start, cancelled: () => false,
    });
    await started.promise;
    draft.remember({ text: 'Newer title', ws: 'Finance' });
    release.resolve();
    const outcome = await saving;
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      name: 'CreateFinding', input: expect.objectContaining({ source: 'answerCard', sources }),
    }));
    expect(outcome).toMatchObject({ kind: 'saved', editing: true, made: { origin: 'chat', sources } });
    const [finding] = Object.values(store.get().findings);
    expect(editDrafts.get(finding.id)).toMatchObject({ title: 'Newer title', ws: 'Finance' });
    const question = { text: '  What changed?  ', ws: 'Legal' };
    const questionDraft = answerCardDraft(new Map(), 'reply', question);
    expect(await saveAnswerQuestion(store, {
      dealId, linkedFinding: finding.id, draft: questionDraft, sent: question, cancelled: () => true,
    })).toBe(false);
    expect(dispatch).toHaveBeenCalledWith({
      name: 'CreateQuestion', input: {
        dealId, linkedFinding: finding.id, source: 'answerCard', text: 'What changed?', workstream: 'Legal',
      },
    });
    expect(Object.values(store.get().questions)).toMatchObject([{ linkedFinding: finding.id, text: 'What changed?' }]);
  } finally {
    await store.quiesce();
  }
});
