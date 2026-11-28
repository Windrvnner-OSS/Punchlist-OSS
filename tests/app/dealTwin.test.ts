import { distinguishingWords, normalizeTwinLabel } from '../../src/app/dealLabel';
// Deals with the same name are told apart by their counterparty and the day they were made.
import { describe, it, expect } from 'vitest';
import { dealTwin, dealLabel, replaceNoticeDealNames } from '../../src/app/state';
import type { Deal } from '../../src/domain/model';

const deal = (id: string, name: string, counterparty: string, createdAt: string) => ({ id, name, counterparty, createdAt }) as unknown as Deal;

describe('telling same-named deals apart', () => {
  it('says nothing when no other deal has the name', () => {
    const a = deal('d_a', 'Project Coho', 'Northwind LP', '2026-11-15T12:00:00.000Z'); const b = deal('d_b', 'Project Nod', '', '2026-11-15T12:00:00.000Z');
    expect(dealTwin({ deals: { [a.id]: a, [b.id]: b } as any }, a)).toBe('');
  });
  it('gives the counterparty and the day it was made when another deal has the name, in any capitals', () => {
    const a = deal('d_a', 'Project Coho', 'Northwind LP', '2026-11-15T12:00:00.000Z'); const b = deal('d_b', 'project coho', '', '2025-03-02T12:00:00.000Z');
    const s = { deals: { [a.id]: a, [b.id]: b } as any };
    expect(dealTwin(s, a)).toBe('Northwind LP · Nov 15, 2026'); expect(dealTwin(s, b)).toBe('Mar 2, 2025');
  });
  it('in the sidebar, gives only what tells it apart: the counterparty when no other has it, else the day when no other was made that day, else both', () => {
    const a = deal('d_a', 'Project Coho', 'Northwind LP', '2026-11-15T12:00:00.000Z'), b = deal('d_b', 'Project Coho', 'Tailwind', '2026-11-15T13:00:00.000Z');
    const c = deal('d_c', 'Project Coho', 'Tailwind', '2025-03-02T12:00:00.000Z'), e = deal('d_e', 'Project Coho', 'Tailwind', '2025-03-02T15:00:00.000Z');
    const s = { deals: { [a.id]: a, [b.id]: b, [c.id]: c } as any };
    expect([dealTwin(s, a, true), dealTwin(s, b, true), dealTwin(s, c, true)]).toEqual(['Northwind LP', 'Tailwind · Nov 15, 2026', 'Mar 2, 2025']);
    expect(dealTwin({ deals: { [c.id]: c, [e.id]: e } as any }, c, true)).toBe('Tailwind · Mar 2, 2025');   // nothing short tells them apart: the whole of it
  });

  it('names a deal in a confirm or notice with the sidebar line in brackets, only when it has a twin (#27)', () => {
    const a = deal('d_a', 'Project Kestrel', 'Adatum Renewable', '2026-11-15T12:00:00.000Z');
    const b = deal('d_b', 'Project Kestrel', 'Wingtip', '2026-11-16T12:00:00.000Z');
    const c = deal('d_c', 'Project Coho', 'Northwind LP', '2026-11-15T12:00:00.000Z');
    const s = { deals: { [a.id]: a, [b.id]: b, [c.id]: c } as any };
    expect([dealLabel(s, a), dealLabel(s, b), dealLabel(s, c)])
      .toEqual(['Project Kestrel (Adatum Renewable)', 'Project Kestrel (Wingtip)', 'Project Coho']);
    // the same counterparty: the day; and where neither alone tells them apart, both, joined so a notice keeps it whole
    const d = deal('d_d', 'Project Kestrel', 'Wingtip', '2025-03-02T12:00:00.000Z');
    const e = deal('d_e', 'Project Kestrel', 'Wingtip', '2025-03-02T15:00:00.000Z');
    expect(dealLabel({ deals: { [b.id]: b, [d.id]: d } as any }, d)).toBe('Project Kestrel (Mar 2, 2025)');
    expect(dealLabel({ deals: { [d.id]: d, [e.id]: e } as any }, d)).toBe('Project Kestrel (Wingtip, Mar 2, 2025)');
  });
});

it('replaces each deal name literally in a notice and keeps its distinguishing line', () => {
  const at = '2026-11-15T12:00:00.000Z';
  const north = deal('d_a', 'Project North (New) [III]', 'Tailwind', at);
  const south = deal('d_b', 'Project South [III]', 'Contoso', at);
  const state = { deals: { [north.id]: north, [south.id]: south } };
  const text = 'Moved Project North (New) [III] (Tailwind) · Project South [III] and Project North (New) [III]';
  const shorter = (name: string) => (name === north.name ? 'Project North…[III]' : 'Project South…[III]');
  expect(replaceNoticeDealNames(state, text, shorter))
    .toBe('Moved Project North…[III] (Tailwind) · Project South…[III] and Project North…[III]');
  expect(replaceNoticeDealNames(state, 'Saved without a deal name', shorter)).toBe('Saved without a deal name');
});

it('keeps the later distinguishing occurrence of a repeated phrase (#492)', () => {
  const prefix = 'Fund IV Fund V Example Infrastructure Partners ';
  const labels = [prefix + 'Fund IV (Lux) SCSp', prefix + 'Fund V (Lux) SCSp'];
  for (const [index, label] of labels.entries()) {
    const focus = distinguishingWords(label, labels);
    expect(focus?.start).toBe(prefix.length);
    expect(label.slice(focus?.start, focus?.end)).toBe(index ? 'Fund V' : 'Fund IV');
  }
});

it('identifies the highlighted slice in a label with tabs and repeated spaces', () => {
  const text = 'Example\t  Infrastructure   Fund\tIV (Lux) SCSp';
  const other = 'Example Infrastructure Fund V (Lux) SCSp';
  const label = normalizeTwinLabel(text);
  expect(label).toBe('Example Infrastructure Fund IV (Lux) SCSp');
  const focus = distinguishingWords(text, [label, other]);
  expect(focus).toEqual({ start: 23, end: 30 });
  expect(label.slice(focus?.start, focus?.end)).toBe('Fund IV');
});
