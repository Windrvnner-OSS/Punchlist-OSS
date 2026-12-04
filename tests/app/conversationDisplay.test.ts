// @vitest-environment node
import { expect, it } from 'vitest';
import { convKey, pastConversationList, type Scope } from '../../src/app/conversations';
import { initialState, type Message } from '../../src/app/state';
import { displayPairs } from '../../src/app/threads';
import { derivedId } from '../../src/domain/derivedId';
import { Deal, Question } from '../../src/domain/model';

const at = '2026-11-09T10:00:00.000Z';

it('shows consecutive message pairs in order, including a question without an answer', () => {
  const question: Message = { id: 'm1', role: 'me', text: 'First?', state: 'done', at };
  const reply: Message = { id: 'm2', role: 'ai', text: 'Yes.', state: 'done', at };
  const next: Message = { ...question, id: 'm3', text: 'Next?' };
  expect(displayPairs([])).toEqual([]);
  expect(displayPairs([question, reply, next])).toEqual([[question, reply], [next, undefined]]);
});

it('includes the deal and topic only where each past-conversation tag needs it', () => {
  const state = initialState();
  const dealId = derivedId('d', ['past-conversation']);
  const questionId = derivedId('q', ['past-conversation']);
  const record = { rev: 1, createdAt: at, updatedAt: at };
  state.deals[dealId] = Deal.parse({ ...record, id: dealId, name: 'Project Southridge' });
  state.questions[questionId] = Question.parse({
    ...record, id: questionId, dealId, n: 42, text: 'Is the license transferable?',
  });
  const scopes: Scope[] = [{ kind: 'question', dealId, questionId }, { kind: 'deal', dealId }, { kind: 'all' }];
  for (const scope of scopes) {
    state.threads[convKey(scope)] = [{ id: scope.kind, text: scope.kind, at, role: 'me', state: 'done' }];
  }
  const parts = (allDeals: boolean) => pastConversationList(state, { dealId, allDeals, search: '' }, new Date(at))
    .rows.map((row) => row.aboutParts);
  expect(parts(true)).toEqual([['Project Southridge', 'Q42'], ['Project Southridge'], []]);
  expect(parts(false)).toEqual([['Q42'], []]);
});

it('groups newest-first matches across local day, week and year boundaries', () => {
  const state = initialState();
  const now = new Date(2026, 0, 3, 8);
  const dates = [new Date(2025, 11, 27), new Date(2025, 11, 31), new Date(2026, 0, 3), new Date(2026, 0, 1)];
  for (const [index, date] of dates.entries()) {
    const id = 'c000' + index;
    state.threads[convKey({ kind: 'all', conv: id })] = [{
      id, role: 'me', text: index === 3 ? 'Lease' : 'License', state: 'done', at: date.toISOString(),
    }];
  }
  const rows = pastConversationList(state, { allDeals: true, search: 'Lic' }, now).rows;
  expect(rows.map(({ conversation, group, startsGroup }) => [conversation.scope, group, startsGroup])).toEqual([
    [{ kind: 'all', conv: 'c0002' }, 'today', true],
    [{ kind: 'all', conv: 'c0001' }, 'week', true],
    [{ kind: 'all', conv: 'c0000' }, 'older', true],
  ]);
});
