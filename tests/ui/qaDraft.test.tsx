// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import './keptTextSession';
import { ConflictView } from '../../src/ui/conflict';
import { QuestionOpening } from '../../src/ui/conversationParts';
import { QaPage } from '../../src/ui/qa';
import { StoreContext } from '../../src/ui/hooks';
import { RequestDraft } from '../../src/app/commands/drafts';
import { CreateQuestion } from '../../src/app/commands/questions';
import { emptyDeal, make } from '../app/dealKit';

it('shows a waiting draft without its absence annotation across question views', async () => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  const createRange = document.createRange.bind(document);
  const ranges = vi.spyOn(document, 'createRange').mockImplementation(() =>
    Object.assign(createRange(), { getClientRects: () => [] }));
  const answer = 'The ratio is 1.35x. [1] The reset date is unknown.';
  const made = make({ ai: { draft: async () => ({
    ok: true,
    value: {
      status: 'found',
      text: answer + ' [absent]',
      sources: [{ doc: 'Credit Agreement.pdf', docId: 'credit', loc: 'p. 14' }],
    },
  }) } });
  const { store } = made;
  const host = document.createElement('div');
  try {
    const dealId = await emptyDeal(made);
    await store.dispatch(CreateQuestion, { dealId, text: 'What is the ratio and reset date?' });
    const questionId = Object.values(store.get().questions)[0].id;
    const request = await store.dispatch(RequestDraft, { dealId, questionId });
    if (!request.ok) throw new Error(request.error.message);
    await store.settled(request.value.opId);
    store.ui({ selectedQuestion: questionId });
    await act(() => render(
      <StoreContext.Provider value={store}><QaPage dealId={dealId} /></StoreContext.Provider>, host,
    ));
    expect.soft(host.querySelector('.draft .dtext')?.textContent).toBe(answer);
    expect.soft(host.querySelector('.li .rs')?.textContent).toBe('AI' + answer);
    const question = store.get().questions[questionId];
    await act(() => render(
      <StoreContext.Provider value={store}><QuestionOpening question={question} onOpen={() => {}} />
      </StoreContext.Provider>, host,
    ));
    expect.soft(host.querySelector('.dtxt .rb')?.textContent).toBe(answer);

    const version = { id: 'first', by: 'A', from: 'PC A', at: question.updatedAt, data: question, raw: question };
    const other = { ...question, draft: undefined };
    const conflict = { kind: 'question' as const, id: questionId, dealId,
      versions: [version, { ...version, id: 'second', data: other, raw: other }] };
    await act(() => render(
      <StoreContext.Provider value={store}><ConflictView conflict={conflict} /></StoreContext.Provider>, host,
    ));
    expect.soft(host.textContent).toContain(answer);
    expect.soft(host.textContent).not.toContain('[absent]');
  } finally {
    await act(() => render(null, host));
    ranges.mockRestore();
    vi.unstubAllGlobals();
  }
});
