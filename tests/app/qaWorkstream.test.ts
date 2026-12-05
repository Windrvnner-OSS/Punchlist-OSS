import { describe, it, expect } from 'vitest';
import {
  findingWorkstreams, initialState, qaListed, qaWorkstreamChoices, workstreamForNew, NO_WORKSTREAM,
} from '../../src/app/state';
import { questionsToExport } from '../../src/app/exportRows';
import type { Question } from '../../src/domain/model';

// The Q&A workstream filter's "No workstream" choice: the list, its export and a new question
// agree.
const D = 'd_01HZZZZZZZZZZZZZZZZZZZZZZZ';
const q = (n: number, workstream: string): Question => ({
  id: `q_${n}`, dealId: D, n, text: `Question ${n}`, askedBy: 'Lender A', workstream, status: 'open', response: '',
} as unknown as Question);
const rows = [q(1, 'Legal'), q(2, ''), q(3, '   '), q(4, 'Tax')];
const F = (workstream: string) => ({ status: 'all' as const, workstream, text: '' });

describe('the Q&A "No workstream" filter', () => {
  it('lists the questions with no workstream, blank or only spaces, and no others', () => {
    const s = initialState();
    expect(rows.filter((r) => qaListed(s, r, F(NO_WORKSTREAM))).map((r) => r.n)).toEqual([2, 3]);
    expect(rows.filter((r) => qaListed(s, r, F('Legal'))).map((r) => r.n)).toEqual([1]);
  });
  it('exports the same questions the list shows', () => {
    const questions = Object.fromEntries(rows.map((r) => [r.id, r]));
    const s = { ...initialState(), deals: { [D]: { id: D } }, questions };
    const out = questionsToExport(s as never, D, { status: 'all', workstream: NO_WORKSTREAM, from: 'Lender A' });
    expect(out.map((r) => r.n).sort()).toEqual([2, 3]);
  });
  it('offers "No workstream" once, last, and a question added under it has none', () => {
    const names = qaWorkstreamChoices([...rows, q(5, NO_WORKSTREAM)]);
    expect(names.filter((w) => w === NO_WORKSTREAM)).toHaveLength(1);
    expect(names.at(-1)).toBe(NO_WORKSTREAM);
    expect(workstreamForNew(NO_WORKSTREAM)).toBe('');
    expect(workstreamForNew('Legal')).toBe('Legal');
  });
});

describe('the workstream choices at deal scale (#1739)', () => {
  const spellings = ['Legal', 'legal', ' Tax', 'Finance', 'HR', 'Commercial', 'IT', 'Insurance', 'Real estate', ''];
  const many = Array.from({ length: 5_000 }, (_, k) => q(k + 1, spellings[k % spellings.length]));
  // the fastest of five tries, so a busy machine does not fail it; the old per-question pass took about 13 ms here
  const fastest = (work: () => unknown) => Math.min(...Array.from({ length: 5 }, () => {
    const start = performance.now();
    work();
    return performance.now() - start;
  }));

  it('are the same as the choices over the distinct workstreams, and made from those alone', () => {
    expect(qaWorkstreamChoices(many)).toEqual(qaWorkstreamChoices(spellings.map((workstream, k) => q(k, workstream))));
    // opening a question redraws the list with these choices: they must not scale with the questions
    expect(fastest(() => qaWorkstreamChoices(many))).toBeLessThan(3);
  });

  it('give the findings headings the same way', () => {
    const findings = many.map(({ workstream }) => ({ workstream }));
    expect(findingWorkstreams(findings)).toEqual(findingWorkstreams(spellings.map((workstream) => ({ workstream }))));
    expect(fastest(() => findingWorkstreams(findings))).toBeLessThan(3);
  });
});
