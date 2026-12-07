// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { itemSubject, labelProblem, outOfScope, outOfScopeNeed, scopeRule } from '../../src/backend/partyScope';

const PARTIES = [
  '- Target: Aurora Eggs Ltd',
  '- Seller: McKenna family — owns the target',
  '- Buyer: Halberd Capital Partners',
].join('\n');

describe('scopeRule', () => {
  it('names the target and says other parties’ documents do not satisfy an item about it', () => {
    const rule = scopeRule(PARTIES)!;
    expect(rule).toContain('Aurora Eggs Ltd');
    expect(rule).toContain('names no party');
    expect(rule).toContain('another party');
  });
  it('is absent without parties or without a target', () => {
    expect(scopeRule('')).toBeUndefined();
    expect(scopeRule('- Buyer: Halberd Capital Partners')).toBeUndefined();
  });
});

describe('itemSubject', () => {
  it('is the target when an item names no party', () => {
    expect(itemSubject(PARTIES, 'ESG policies and reporting')).toBe('Aurora Eggs Ltd');
  });
  it('is the party an item names by role or by name, ignoring capitals and accents', () => {
    const buyerItem = 'The buyer’s ESG investing requirements for acquisitions';
    expect(itemSubject(PARTIES, buyerItem)).toBe('Halberd Capital Partners');
    expect(itemSubject(PARTIES, 'HALBERD capital partners fund terms')).toBe('Halberd Capital Partners');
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
    const found = outOfScope(PARTIES, 'ESG policies and reporting', places('Halberd Capital Partners'));
    expect(found).toEqual([{ doc: 'd0.pdf', party: 'Halberd Capital Partners' }]);
  });
  it('stands when one place is about the subject, or one covers several parties including it', () => {
    const stands = (...about: unknown[]) => outOfScope(PARTIES, 'ESG policies', places(...about));
    expect(stands('Halberd Capital Partners', 'Aurora Eggs Ltd')).toBeUndefined();
    expect(stands(['Halberd Capital Partners', 'aurora eggs ltd'])).toBeUndefined();
  });
  it('stands when a label is not a party on the list', () => {
    expect(outOfScope(PARTIES, 'ESG policies', places('Halberd Capital Partners', 'an analyst'))).toBeUndefined();
  });
  it('lets a buyer item be satisfied by buyer documents', () => {
    expect(outOfScope(PARTIES, 'The buyer’s ESG requirements', places('Halberd Capital Partners'))).toBeUndefined();
  });
  it('does nothing without a target, without places or with an undecided subject', () => {
    expect(outOfScope('- Buyer: Halberd', 'ESG', places('Halberd'))).toBeUndefined();
    expect(outOfScope(PARTIES, 'ESG', [])).toBeUndefined();
    expect(outOfScope(PARTIES, 'the buyer and the seller', places('Halberd Capital Partners'))).toBeUndefined();
  });
});

describe('outOfScopeNeed', () => {
  it('keeps the other party’s documents named', () => {
    const others = [{ doc: 'halberd_esg.pdf', party: 'Halberd Capital Partners' }];
    const need = outOfScopeNeed(PARTIES, 'ESG policies and reporting', others);
    expect(need).toContain('Aurora Eggs Ltd');
    expect(need).toContain('halberd_esg.pdf (Halberd Capital Partners)');
    expect(need).toContain('ESG policies and reporting');
  });
});

describe('labelProblem', () => {
  it('asks again for a place the model gave no label at all', () => {
    const places = [{ doc: 'a.pdf', about: 'Aurora Eggs Ltd' }, { doc: 'b.pdf', about: undefined }];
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
      { doc: 'a.pdf', about: 'aurora eggs ltd' }, { doc: 'b.pdf', about: ['Halberd Capital Partners'] },
      { doc: 'c.pdf', about: [] }, { doc: 'd.pdf', about: 'an analyst' },
    ];
    expect(labelProblem(places)).toBeUndefined();
  });
});
