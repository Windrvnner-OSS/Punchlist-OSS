// @vitest-environment node
import { expect, test } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { derivedId } from '../../src/domain/derivedId';
import { make } from './conversationsKit';

const dealId = derivedId('d', ['phase-three-deal']);
const questionId = derivedId('q', ['phase-three-question']);
const findingId = derivedId('f', ['phase-three-finding']);
const target = { dealId, questionId };

test.each([
  { name: 'SelectResponseMerge', input: { ...target, seen: null, rev: 1, again: false } },
  { name: 'CloseSettledQuestions', input: { dealId, questionIds: [questionId] }, base: 'bulk' },
  { name: 'RequestQuestionDraft', input: target },
  { name: 'PatchPreferences', input: target },
  { name: 'CreateQuestion', input: { dealId, text: 'Question', source: 'answerCard' } },
  {
    name: 'CreateFinding', input: { dealId, title: 'Finding', workstream: 'Legal', body: [],
      sources: [], source: 'answerCard' },
  },
  {
    name: 'UseAsResponse', input: { ...target, text: 'Answer', sources: [], over: '' },
    base: { conversation: 'deal', answerId: 'answer', linkedFinding: null },
  },
  {
    name: 'AcceptDraft', input: target,
    base: {
      rev: 1, response: '', linkedFinding: null,
      draft: { status: 'found', text: 'Answer', sources: [], forWording: 'question wording' },
    },
  },
  { name: 'AttachDocumentToFinding', input: { dealId, findingId, doc: 'Report.pdf', docId: 'report' } },
])('the window refuses extra input in $name before journaling', async (request) => {
  const { store, repo } = make();
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    const before = await repo.list('op');
    const result = await session.dispatch({ ...request, input: { ...request.input, unexpected: true } });
    expect(result).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    expect(await repo.list('op')).toEqual(before);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});
