import { describe, it, expect, vi } from 'vitest';
import {
  initialState, qaListed, qaWorkstreamChoices, NO_WORKSTREAM,
} from '../../src/app/state';
import { questionsToExport } from '../../src/app/exportRows';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import type { Question } from '../../src/domain/model';

// The Q&A workstream filter's "No workstream" choice agrees with the export.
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
  it('offers "No workstream" once, last', () => {
    const names = qaWorkstreamChoices([...rows, q(5, NO_WORKSTREAM)]);
    expect(names.filter((w) => w === NO_WORKSTREAM)).toHaveLength(1);
    expect(names.at(-1)).toBe(NO_WORKSTREAM);
  });
});

describe('the workstream choices at deal scale (#1739)', () => {
  const spellings = ['Legal', 'legal', ' Tax', 'Finance', 'HR', 'Commercial', 'IT', 'Insurance', 'Real estate', ''];
  const portfolio = portfolioQuestions();
  const spellingsSet = new Set(spellings);
  let visits = 0;
  const many = Array.from({ length: 5000 }, (_, index) => ({
    ...q(index + 1, ''), text: portfolio[index % portfolio.length],
    get workstream() {
      visits++;
      return spellings[index % spellings.length];
    },
  }));

  function draw(input: Pick<Question, 'workstream'>[]) {
    const original = String.prototype.trim;
    let trims = 0;
    const spy = vi.spyOn(String.prototype, 'trim').mockImplementation(function (this: string) {
      if (spellingsSet.has(String(this))) trims++;
      return original.call(this);
    });
    visits = 0;
    try {
      const choices = qaWorkstreamChoices(input);
      return { choices, trims, visits };
    } finally {
      spy.mockRestore();
    }
  }

  it('scans question workstreams once and only normalizes the distinct stored spellings on redraw', () => {
    const distinct = draw(spellings.map((workstream) => ({ workstream })));
    expect(distinct.choices).toContain('Finance');
    expect(distinct.choices).toContain('Tax');
    expect(distinct.choices).not.toContain('legal');
    expect(distinct.choices.at(-1)).toBe(NO_WORKSTREAM);
    qaWorkstreamChoices(many);
    const redrawn = draw(many);
    expect(redrawn).toEqual({ choices: distinct.choices, trims: distinct.trims, visits: many.length });
    // Keep main's fastest-of-five elapsed bound alongside the operation-count proof.
    const elapsed = Math.min(...Array.from({ length: 5 }, () => {
      const started = performance.now();
      qaWorkstreamChoices(many);
      return performance.now() - started;
    }));
    expect(elapsed, `Redrawing the workstream choices took ${elapsed} ms`).toBeLessThan(3);
  });
});
