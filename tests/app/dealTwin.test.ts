import { distinguishingWords, normalizeTwinLabel } from '../../src/app/dealLabel';
// Deals with the same name are told apart by their counterparty and the day they were made.
import { describe, it, expect } from 'vitest';
import { dealTwin, dealLabel, dealTwinLabels } from '../../src/app/state';
import { replaceNoticeDealNames } from '../../src/app/undoNotice';
import { EditDeal } from '../../src/app/commands/deals';
import { namesMatch } from '../../src/domain/names';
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
  it('labels accented and capitalized twins while keeping inner spaces significant', () => {
    const at = '2026-11-15T12:00:00.000Z';
    const deals = [
      deal('accented', 'Project Lucérne', 'Wingtip', at),
      deal('upper', 'PROJECT LUCERNE', 'Adatum', at),
      deal('lower', 'project lucerne', 'Contoso', at),
      deal('spaced', 'Project  Lucerne', 'Oak', at),
    ];
    const state = { deals: Object.fromEntries(deals.map((item) => [item.id, item])) };
    const label = dealTwinLabels(deals);
    const expected = ['Wingtip', 'Adatum', 'Contoso', ''];
    expect(deals.map((item) => [dealTwin(state, item, true), label(item, true)]))
      .toEqual(expected.map((text) => [text, text]));
  });

  it('uses the day when twin counterparties differ only in capitals and accents', () => {
    const deals = [
      deal('accented', 'Project Coho', 'Wíngtip', '2026-11-15T12:00:00.000Z'),
      deal('upper', 'Project Coho', 'WINGTIP', '2026-11-17T12:00:00.000Z'),
      deal('plain', 'Project Coho', 'Wingtip', '2026-11-19T12:00:00.000Z'),
    ];
    const state = { deals: Object.fromEntries(deals.map((item) => [item.id, item])) };
    const label = dealTwinLabels(deals);
    const expected = ['Nov 15, 2026', 'Nov 17, 2026', 'Nov 19, 2026'];
    expect(deals.map((item) => [dealTwin(state, item, true), label(item, true)]))
      .toEqual(expected.map((text) => [text, text]));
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

it('shortens only the deals a notice carries by id, each name literally, and keeps its distinguishing line', () => {
  const at = '2026-11-15T12:00:00.000Z';
  const north = deal('d_a', 'Project North (New) [III]', 'Tailwind', at);
  const south = deal('d_b', 'Project South [III]', 'Contoso', at);
  const state = { deals: { [north.id]: north, [south.id]: south } };
  const text = 'Moved Project North (New) [III] (Tailwind) · Project South [III] and Project North (New) [III]';
  const shorter = (name: string) => (name === north.name ? 'Project North…[III]' : 'Project South…[III]');
  expect(replaceNoticeDealNames(state, { text, dealIds: [north.id, south.id] }, shorter))
    .toBe('Moved Project North…[III] (Tailwind) · Project South…[III] and Project North…[III]');
  // a deal the notice does not carry is left as written, even when its name is in the words
  expect(replaceNoticeDealNames(state, { text, dealIds: [north.id] }, shorter))
    .toBe('Moved Project North…[III] (Tailwind) · Project South [III] and Project North…[III]');
  expect(replaceNoticeDealNames(state, { text }, shorter)).toBe(text);
  expect(replaceNoticeDealNames(state, { text: 'Saved without a deal name', dealIds: [north.id] }, shorter))
    .toBe('Saved without a deal name');
});

it('shortens a name that another carried deal’s name contains without cutting into the longer one', () => {
  const at = '2026-11-15T12:00:00.000Z';
  const short = deal('d_s', 'Project North', 'A', at);
  const long = deal('d_l', 'Project North Expansion', 'B', at);
  const state = { deals: { [short.id]: short, [long.id]: long } };
  const shorter = (name: string) => `<${name.length}>`;
  const text = 'Project North Expansion moved to Project North';
  expect(replaceNoticeDealNames(state, { text, dealIds: [short.id, long.id] }, shorter))
    .toBe('<23> moved to <13>');
});

it('a rename and a move carry the id of the deal they name, among 200 deals sharing one name', () => {
  const at = '2026-11-15T12:00:00.000Z';
  const twin = (k: number) => ({ ...deal(`d_${k}`, 'Project Twin', `Firm ${k}`, at), folders: [] });
  const twins = Array.from({ length: 200 }, (_, k) => twin(k));
  const state = { deals: Object.fromEntries(twins.map((d) => [d.id, d])) } as any;
  const ctx = { at, actor: 'adoe' } as any;
  const renamed = EditDeal.plan(state, { dealId: 'd_77', name: 'Project Twin Two' } as any, ctx);
  expect(renamed.ok && renamed.value.dealIds).toEqual(['d_77']);
  const moved = EditDeal.plan(state, { dealId: 'd_5', group: 'monitor' } as any, ctx);
  expect(moved.ok && moved.value.dealIds).toEqual(['d_5']);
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

it('uses a single space for each run of label whitespace', () => {
  expect(normalizeTwinLabel('Example\t  Infrastructure   Fund\tIV (Lux) SCSp'))
    .toBe('Example Infrastructure Fund IV (Lux) SCSp');
});


function spellingVariant(word: string, bits: number) {
  return [...word].map((letter, index) => bits & (1 << index) ? letter.toUpperCase() : letter).join('');
}

it('groups 2,048 deals by namesMatch regardless of input order', () => {
  const deals = Array.from({ length: 2048 }, (_, index) => {
    const variant = index % 128;
    const group = Math.floor(index / 256);
    const spaces = index % 256 < 128 ? ' ' : '  ';
    const name = spellingVariant(variant % 2 ? 'lucérne' : 'lucerne', variant);
    const party = spellingVariant(variant % 2 ? 'wíngtip' : 'wingtip', variant);
    const day = variant === 1 || variant === 2 ? '17' : '15';
    return deal(`scale-${index}`, `Project${spaces}${name} ${group}`, variant === 0 ? 'Oak' : party,
      `2026-11-${day}T12:00:00.000Z`);
  });
  // A deterministic permutation since 791 and 2,048 are coprime.
  const shuffled = deals.map((_, index) => deals[(index * 791 + 127) % deals.length]);
  const labels = dealTwinLabels(deals);
  const shuffledLabels = dealTwinLabels(shuffled.values());
  for (const item of deals) {
    const group = deals.filter((other) => namesMatch(item.name, other.name));
    const day = item.createdAt.includes('-17T') ? 'Nov 17, 2026' : 'Nov 15, 2026';
    const full = `${item.counterparty} · ${day}`;
    const uniqueParty = group.filter((other) => namesMatch(item.counterparty, other.counterparty)).length === 1;
    const uniqueDay = group.filter((other) => item.createdAt === other.createdAt).length === 1;
    const short = uniqueParty ? item.counterparty : uniqueDay ? day : full;
    expect([labels(item), labels(item, true), shuffledLabels(item), shuffledLabels(item, true)], item.id)
      .toEqual([full, short, full, short]);
  }
});
