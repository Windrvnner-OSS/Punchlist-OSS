// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { itemSubject, labelProblem, outOfScope, outOfScopeNeed, scopeRule } from '../../src/backend/partyScope';

/** made-up deals with different parties, roles and topics: nothing here depends on one deal */
const DEALS = [
  { target: 'Bluefin Marine Ltd', other: 'Orchid Holdings', role: 'Buyer', third: 'Reyes family', thirdRole: 'Seller',
    plain: 'Insurance cover and claims history' },
  { target: 'Kestrel Freight GmbH', other: 'Quayside Lending', role: 'Lender', third: 'Marlow Advisers', thirdRole: 'Sponsor',
    plain: 'Customer contracts and termination rights' },
  { target: 'Pinewood Retail Inc', other: 'Ridgeline Funds', role: 'Sponsor', third: 'Tallow Ledger & Co Co', thirdRole: 'Adviser',
    plain: 'Property lease schedule' },
];

describe.each(DEALS)('party scope on a deal for $target', (d) => {
  const parties = `- Target: ${d.target}\n- ${d.role}: ${d.other}\n- ${d.thirdRole}: ${d.third} — a note`;
  const places = (...about: unknown[]) => about.map((a, i) => ({ doc: `d${i}.pdf`, about: a }));
  const roleItem = `The ${d.role.toLowerCase()}’s requirements for ${d.plain.toLowerCase()}`;

  it('writes a rule that names the target, and is absent without one', () => {
    const rule = scopeRule(parties)!;
    expect(rule).toContain(d.target);
    expect(rule).toContain('names no party');
    expect(scopeRule('')).toBeUndefined();
    expect(scopeRule(`- ${d.role}: ${d.other}`)).toBeUndefined();
  });

  it('takes the target as the subject of an item that names no party', () => {
    expect(itemSubject(parties, d.plain)).toBe(d.target);
  });

  it('takes the party an item names by role or by name, ignoring capitals and accents', () => {
    expect(itemSubject(parties, roleItem)).toBe(d.other);
    expect(itemSubject(parties, `${d.other.toUpperCase()} terms`)).toBe(d.other);
  });

  it('decides nothing when an item names several parties', () => {
    expect(itemSubject(parties, `Contracts between the ${d.role.toLowerCase()} and the ${d.thirdRole.toLowerCase()}`))
      .toBeUndefined();
  });

  it('returns the places when every one is about another listed party', () => {
    expect(outOfScope(parties, d.plain, places(d.other))).toEqual([{ doc: 'd0.pdf', party: d.other }]);
    expect(outOfScope(parties, d.plain, places(d.other, d.third))).toHaveLength(2);
  });

  it('stands when a place is about the subject, covers several parties with it, or is about none of them', () => {
    expect(outOfScope(parties, d.plain, places(d.other, d.target))).toBeUndefined();
    expect(outOfScope(parties, d.plain, places([d.other, d.target.toLowerCase()]))).toBeUndefined();
    expect(outOfScope(parties, d.plain, places(d.other, 'an industry body'))).toBeUndefined();
    expect(outOfScope(parties, d.plain, places(d.other, []))).toBeUndefined();
  });

  it('lets an item about another party be satisfied by that party’s documents', () => {
    expect(outOfScope(parties, roleItem, places(d.other))).toBeUndefined();
    expect(outOfScope(parties, roleItem, places(d.target))).toEqual([{ doc: 'd0.pdf', party: d.target }]);
  });

  it('does nothing without a target, without places or with an undecided subject', () => {
    expect(outOfScope(`- ${d.role}: ${d.other}`, d.plain, places(d.other))).toBeUndefined();
    expect(outOfScope(parties, d.plain, [])).toBeUndefined();
    const both = `the ${d.role.toLowerCase()} and the ${d.thirdRole.toLowerCase()}`;
    expect(outOfScope(parties, both, places(d.other))).toBeUndefined();
  });

  it('names the other party’s documents in the need', () => {
    const need = outOfScopeNeed(parties, d.plain, [{ doc: 'one.pdf', party: d.other }]);
    expect(need).toContain(d.target);
    expect(need).toContain(`one.pdf (${d.other})`);
    expect(need).toContain(d.plain);
  });
});

describe('item words', () => {
  const parties = '- Target: Test Co\n- Buyer: Zed Capital\n- Adviser: Sun';
  it('match whole words only: buyers is not the buyer, Sunday is not a party called Sun', () => {
    expect(itemSubject(parties, 'List of key buyers and customers')).toBe('Test Co');
    expect(itemSubject(parties, 'Sunday trading hours policy')).toBe('Test Co');
    expect(itemSubject(parties, 'Targeted capex plan')).toBe('Test Co');
    expect(itemSubject(parties, 'The buyer’s funding')).toBe('Zed Capital');
  });
  it('keep a word whole when its script uses combining marks', () => {
    expect(itemSubject('- Target: Test Co\n- Buyer: का', 'काका audit')).toBe('Test Co');
  });
});

describe('labelProblem', () => {
  it('asks again for a place the model gave no label at all, or a malformed one', () => {
    const why = labelProblem([{ doc: 'a.pdf', about: 'X' }, { doc: 'b.pdf', about: undefined }]);
    expect(why).toContain('"about"');
    expect(why).toContain('b.pdf');
    expect(labelProblem([{ doc: 'a.pdf', about: [null] }])).toContain('a.pdf');
    expect(labelProblem([{ doc: 'a.pdf', about: [{ party: 'X' }] }])).toContain('a.pdf');
  });
  it('accepts a name, several names, an empty list, or a name off the list', () => {
    const places = [
      { doc: 'a.pdf', about: 'one' }, { doc: 'b.pdf', about: ['one', 'two'] },
      { doc: 'c.pdf', about: [] }, { doc: 'd.pdf', about: 'an analyst' },
    ];
    expect(labelProblem(places)).toBeUndefined();
  });
});
