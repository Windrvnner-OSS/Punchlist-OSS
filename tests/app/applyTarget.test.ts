import { expect, it } from 'vitest';
import { applyTarget } from '../../src/app/applyTarget';
import type { Plan } from '../../src/app/command';
import { initialState } from '../../src/app/state';
import type { Finding, Operation } from '../../src/domain/model';

it('applies a finding receipt without enumerating the 2,000 questions in its state', () => {
  const before = initialState();
  const questions = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [
    `q_${index}`, { id: `q_${index}` },
  ]));
  let enumerated = 0;
  before.questions = new Proxy(questions as typeof before.questions, {
    ownKeys(target) {
      enumerated += Reflect.ownKeys(target).length;
      return Reflect.ownKeys(target);
    },
  });
  const record = { id: 'f_1', title: 'Existing finding', rev: 1 };
  before.findings[record.id] = record as Finding;
  const op: Operation = {
    id: 'op_1', command: 'EditFinding', input: {}, targets: [record.id],
    state: 'succeeded', startedAt: '2026-11-12T09:00:00.000Z',
  };
  const upsert = { kind: 'finding' as const, record: { ...record, title: 'Updated finding' }, expectedRev: 1 };
  const plan: Plan = { upserts: [upsert], audit: [] };

  const next = applyTarget(before, plan, { [record.id]: 2 }, op, [], {
    conflictOf: () => null,
    shownQuestion: (question) => question,
  });

  expect(next.findings[record.id]).toEqual({ ...record, title: 'Updated finding', rev: 2 });
  expect(before.findings[record.id]).toEqual(record);
  expect(next.questions).toBe(before.questions);
  expect(enumerated).toBe(0);
});
