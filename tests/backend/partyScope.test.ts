// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { itemSubjects, labelProblem, outOfScope, outOfScopeNeed, scopeRule } from '../../src/backend/partyScope';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

/** made-up deals with different parties, roles and topics: nothing here depends on one deal */
const DEALS = [
  { target: 'Bluefin Marine Ltd', other: 'Orchid Holdings', role: 'Buyer', third: 'Reyes family', thirdRole: 'Seller',
    plain: 'Insurance cover and claims history' },
  { target: 'Kestrel Freight GmbH', other: 'Quayside Lending', role: 'Lender', third: 'Marlow Advisers',
    thirdRole: 'Sponsor', plain: 'Customer contracts and termination rights' },
  { target: 'Pinewood Retail Inc', other: 'Ridgeline Funds', role: 'Sponsor', third: 'Tallow & Co',
    thirdRole: 'Adviser', plain: 'Property lease schedule' },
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
    expect(itemSubjects(parties, d.plain)).toEqual([d.target]);
  });

  it('does not enforce an item that mentions another party by role or name, ignoring capitals and accents', () => {
    expect(itemSubjects(parties, roleItem)).toBeUndefined();
    expect(itemSubjects(parties, `${d.other.toUpperCase()} terms`)).toBeUndefined();
  });

  it('counts documents about any target when there are several', () => {
    const two = `${parties}\n- Target: Second Target Ltd`;
    expect(itemSubjects(two, d.plain)).toEqual([d.target, 'Second Target Ltd']);
    expect(outOfScope(two, d.plain, places('Second Target Ltd'))).toBeUndefined();
    expect(outOfScope(two, d.plain, places(d.other))).toHaveLength(1);
  });

  it('keeps a place that also carries a label off the list', () => {
    expect(outOfScope(parties, d.plain, places([d.other, 'Unlisted Company']))).toBeUndefined();
  });

  it('decides nothing when an item names several parties', () => {
    expect(itemSubjects(parties, `Contracts between the ${d.role.toLowerCase()} and the ${d.thirdRole.toLowerCase()}`))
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

  it('leaves an item that mentions another party alone, whichever documents it cites', () => {
    expect(outOfScope(parties, roleItem, places(d.other))).toBeUndefined();
    expect(outOfScope(parties, roleItem, places(d.target))).toBeUndefined();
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
    expect(itemSubjects(parties, 'List of key buyers and customers')).toEqual(['Test Co']);
    expect(itemSubjects(parties, 'Sunday trading hours policy')).toEqual(['Test Co']);
    expect(itemSubjects(parties, 'Targeted capex plan')).toEqual(['Test Co']);
    expect(itemSubjects(parties, 'The buyer’s funding')).toBeUndefined();
  });
  it('keep a word whole when its script uses combining marks', () => {
    expect(itemSubjects('- Target: Test Co\n- Buyer: का', 'काका audit')).toEqual(['Test Co']);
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

describe('a party that holds several roles on one line', () => {
  const parties = '- Sponsor / Target: Bluefin Marine Ltd\n- Sponsor / Buyer: Orchid Holdings — a note';

  it('is the target through any of its roles', () => {
    expect(scopeRule(parties)).toContain('The target is Bluefin Marine Ltd.');
  });

  it('is recognised by each of its roles in an item', () => {
    expect(itemSubjects(parties, 'The buyer’s constitutional documents')).toBeUndefined();
    expect(itemSubjects(parties, 'The sponsor’s constitutional documents')).toBeUndefined();
    expect(itemSubjects(parties, 'Insurance cover')).toEqual(['Bluefin Marine Ltd']);
  });
});

it('classifies every question and its evidence across a portfolio-sized diligence log', () => {
  const asks = portfolioQuestions();
  const fixture = asks.map((ask, index) => {
    const deal = DEALS[index % DEALS.length];
    const group = Math.floor(index / DEALS.length) % 6;
    const subjects = group === 1 || group === 2 ? undefined : [deal.target];
    const text = [
      ask,
      `The ${deal.role.toLowerCase()}’s view on ${ask}`,
      `${deal.other.toUpperCase()} comments on ${ask}`,
      `${deal.target}: ${ask}`,
      `${deal.role.toLowerCase()}s' standard terms: ${ask}`,
      ask,
    ][group];
    const about = group === 3 ? deal.target : group === 5 ? `${deal.other} II` : deal.other;
    const evidence = { doc: `review-${index + 1}.pdf`, about };
    const outside = group === 0 || group === 4 ? [{ doc: evidence.doc, party: deal.other }] : undefined;
    const parties = `- Target: ${deal.target}\n- ${deal.role}: ${deal.other}\n- ${deal.thirdRole}: ${deal.third}`;
    return { id: index + 1, text, parties, evidence, subjects, outside };
  });
  const actual = fixture.map(({ id, parties, text, evidence }) => ({
    id, subjects: itemSubjects(parties, text), outside: outOfScope(parties, text, [evidence]),
  }));
  expect(actual).toEqual(fixture.map(({ id, subjects, outside }) => ({ id, subjects, outside })));
});
