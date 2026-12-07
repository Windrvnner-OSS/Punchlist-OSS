// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { itemSubject, labelProblem, outOfScope, outOfScopeNeed, scopeRule } from '../../src/backend/partyScope';

const PARTIES = [
  '- Target: Acme Foods Ltd',
  '- Seller: founding family — owns the target',
  '- Buyer: Northgate Capital Partners',
].join('\n');

describe('scopeRule', () => {
  it('names the target and says other parties’ documents do not satisfy an item about it', () => {
    const rule = scopeRule(PARTIES)!;
    expect(rule).toContain('Acme Foods Ltd');
    expect(rule).toContain('names no party');
    expect(rule).toContain('another party');
  });
  it('is absent without parties or without a target', () => {
    expect(scopeRule('')).toBeUndefined();
    expect(scopeRule('- Buyer: Northgate Capital Partners')).toBeUndefined();
  });
});

describe('itemSubject', () => {
  it('is the target when an item names no party', () => {
    expect(itemSubject(PARTIES, 'ESG policies and reporting')).toBe('Acme Foods Ltd');
  });
  it('is the party an item names by role or by name, ignoring capitals and accents', () => {
    const buyerItem = 'The buyer’s ESG investing requirements for acquisitions';
    expect(itemSubject(PARTIES, buyerItem)).toBe('Northgate Capital Partners');
    expect(itemSubject(PARTIES, 'NORTHGATE capital partners fund terms')).toBe('Northgate Capital Partners');
  });
  it('matches whole words only: buyers is not the buyer, Sunday is not a party called Sun', () => {
    const parties = '- Target: Acme Corp\n- Buyer: Zed Capital\n- Adviser: Sun';
    expect(itemSubject(parties, 'List of key buyers and customers')).toBe('Acme Corp');
    expect(itemSubject(parties, 'Sunday trading hours policy')).toBe('Acme Corp');
    expect(itemSubject(parties, 'Targeted capex plan')).toBe('Acme Corp');
    expect(itemSubject(parties, 'The buyer’s funding')).toBe('Zed Capital');
  });
  it('keeps a word whole when its script uses combining marks', () => {
    expect(itemSubject('- Target: Acme\n- Buyer: का', 'काका ESG')).toBe('Acme');
  });
  it('is not decided when an item names several parties', () => {
    expect(itemSubject(PARTIES, 'Contracts between the buyer and the seller')).toBeUndefined();
  });
});

describe('outOfScope', () => {
  const places = (...about: unknown[]) => about.map((a, i) => ({ doc: `d${i}.pdf`, about: a }));
  it('returns the places when every one is about another recognised party', () => {
    const found = outOfScope(PARTIES, 'ESG policies and reporting', places('Northgate Capital Partners'));
    expect(found).toEqual([{ doc: 'd0.pdf', party: 'Northgate Capital Partners' }]);
  });
  it('stands when one place is about the subject, or one covers several parties including it', () => {
    const stands = (...about: unknown[]) => outOfScope(PARTIES, 'ESG policies', places(...about));
    expect(stands('Northgate Capital Partners', 'Acme Foods Ltd')).toBeUndefined();
    expect(stands(['Northgate Capital Partners', 'acme foods ltd'])).toBeUndefined();
  });
  it('stands when a label is not a party on the list', () => {
    expect(outOfScope(PARTIES, 'ESG policies', places('Northgate Capital Partners', 'an analyst'))).toBeUndefined();
  });
  it('lets a buyer item be satisfied by buyer documents', () => {
    expect(outOfScope(PARTIES, 'The buyer’s ESG requirements', places('Northgate Capital Partners'))).toBeUndefined();
  });
  it('does nothing without a target, without places or with an undecided subject', () => {
    expect(outOfScope('- Buyer: Northgate', 'ESG', places('Northgate'))).toBeUndefined();
    expect(outOfScope(PARTIES, 'ESG', [])).toBeUndefined();
    expect(outOfScope(PARTIES, 'the buyer and the seller', places('Northgate Capital Partners'))).toBeUndefined();
  });
});

describe('outOfScopeNeed', () => {
  it('keeps the other party’s documents named', () => {
    const others = [{ doc: 'buyer_esg.pdf', party: 'Northgate Capital Partners' }];
    const need = outOfScopeNeed(PARTIES, 'ESG policies and reporting', others);
    expect(need).toContain('Acme Foods Ltd');
    expect(need).toContain('buyer_esg.pdf (Northgate Capital Partners)');
    expect(need).toContain('ESG policies and reporting');
  });
});

describe('labelProblem', () => {
  it('asks again for a place the model gave no label at all', () => {
    const places = [{ doc: 'a.pdf', about: 'Acme Foods Ltd' }, { doc: 'b.pdf', about: undefined }];
    const why = labelProblem(places);
    expect(why).toContain('"about"');
    expect(why).toContain('b.pdf');
  });
  it('asks again for a malformed label: an array that holds anything but names', () => {
    expect(labelProblem([{ doc: 'a.pdf', about: [null] }])).toContain('a.pdf');
    expect(labelProblem([{ doc: 'a.pdf', about: [{ party: 'Buyer' }] }])).toContain('a.pdf');
  });
  it('accepts labels from the list, an empty list, or a name off the list (a market study about none of them)', () => {
    const places = [
      { doc: 'a.pdf', about: 'acme foods ltd' }, { doc: 'b.pdf', about: ['Northgate Capital Partners'] },
      { doc: 'c.pdf', about: [] }, { doc: 'd.pdf', about: 'an analyst' },
    ];
    expect(labelProblem(places)).toBeUndefined();
  });
});
