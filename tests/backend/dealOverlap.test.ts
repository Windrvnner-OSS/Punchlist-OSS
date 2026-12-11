import { describe, expect, it } from 'vitest';
import { dealOverlap, type OverlapRules } from '../../src/backend/dealOverlap';

const ids = (count: number) => Array.from({ length: count }, (_, i) => `doc_${i}`);
const held = (...docs: string[]) => new Set(docs);
const rules: OverlapRules = { percent: 10, commonIn: 3, least: 2 };

describe('whether other deals hold enough of a deal to say so', () => {
  const mine = ids(10);
  const others = new Map([['d2', held(...mine.slice(0, 2))]]);
  it('follows the percent it is given: strictly more than it', () => {
    expect(dealOverlap(mine, others, { ...rules, percent: 10 })).not.toBeNull();
    expect(dealOverlap(mine, others, { ...rules, percent: 20 })).toBeNull();
    expect(dealOverlap(mine, others, { ...rules, percent: 19 })).not.toBeNull();
  });
  it('follows the fewest shared documents it is given', () => {
    expect(dealOverlap(mine, others, { ...rules, least: 3 })).toBeNull();
    expect(dealOverlap(mine, others, { ...rules, least: 2 })).not.toBeNull();
  });
  it('follows how many deals make a document common material', () => {
    const three = new Map([
      ['d2', held(mine[0], mine[1], mine[2])],
      ['d3', held(mine[0], mine[1])],
      ['d4', held(mine[0])],
    ]);
    // mine[0] is held by three deals, mine[1] by two, mine[2] by one
    expect(dealOverlap(mine, three, { ...rules, commonIn: 3 })).toEqual({
      docs: 2, of: 10, deals: [{ dealId: 'd2', docs: 2 }, { dealId: 'd3', docs: 1 }],
    });
    expect(dealOverlap(mine, three, { ...rules, commonIn: 4 })).toEqual({
      docs: 3, of: 10, deals: [{ dealId: 'd2', docs: 3 }, { dealId: 'd3', docs: 2 }, { dealId: 'd4', docs: 1 }],
    });
  });
  it('is the share of all the deal’s documents, the common ones included in what it is out of', () => {
    const common = ids(100).map((d) => `common_${d}`);
    const all = [...mine, ...common];
    const crowd = new Map(['a', 'b', 'c'].map((id) => [id, held(...common)]));
    crowd.set('d2', held(mine[0], mine[1]));
    expect(dealOverlap(all, crowd, rules)).toBeNull();
  });
});

it.each([239, 240, 241])('counts %i noncommon overlaps among 2,400 documents', (overlap) => {
  const mine = ids(2400);
  const common = mine.slice(0, 400);
  const first = mine.slice(1300, 1450);
  const second = mine.slice(-overlap + 150);
  const others = new Map([
    ['asset-sale', held(...common, ...first, ...second.slice(0, 10), 'private_sale')],
    ['refinancing', held(...common, ...second, 'private_refinance')],
    ['precedent-room', held(...common, 'private_template')],
  ]);
  expect(dealOverlap(mine, others, rules)).toEqual(overlap === 241 ? {
    docs: 241,
    of: 2400,
    deals: [{ dealId: 'asset-sale', docs: 160 }, { dealId: 'refinancing', docs: 91 }],
  } : null);
});
