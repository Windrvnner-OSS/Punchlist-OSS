// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  norm, key, foldedWordingKey, itemId, itemsFor, orderItems, dealLayers, Item, firmOf, listId,
} from '../../src/domain/checklist';

const D = 'd_01HZZZZZZZZZZZZZZZZZZZZZZZ';
const list = (lists: any[]) => firmOf(lists.map((l) => ({ ...l, id: listId(l.layer, l.name), rev: 1, createdAt: '2026-11-14T10:00:00.000Z', updatedAt: '2026-11-14T10:00:00.000Z', file: '', fileDate: '' })));
const layer = (l: string, name: string, items: string[]) => ({
  layer: l,
  name,
  items: items.map((text) => ({ text })),
  by: 'adoe',
  at: '2026-11-14T10:00:00.000Z',
});

describe('wording', () => {
  it('norm straightens quotes and dashes, drops invisible characters and collapses spaces', () => {
    expect(norm('  The sponsor’s “equity” is   in place – fully​  ')).toBe('The sponsor\'s "equity" is in place - fully');
    expect(norm('ofﬁce')).toBe('office');
    expect(norm('co­operation')).toBe('cooperation');
  });
  it('key ignores capitals and accents and keeps spaces and punctuation as written', () => {
    expect(key('Insurance is IN place')).toBe(key('insurance is in place'));
    expect(key('Crédit agreement')).toBe(key('credit AGREEMENT'));
    expect(key('Insurance is in place.')).not.toBe(key('insurance is in place'));
    expect(key('The sponsor’s “equity”')).not.toBe(key('The sponsor\'s "equity"'));
    expect(key('Term – five years')).not.toBe(key('Term - five years'));
    expect(key('two  spaces')).not.toBe(key('two spaces'));
    expect(key('  edge spaces ')).toBe(key('edge spaces'));
    expect(key('a.b')).toBe('a.b');
  });
  it('wording of only spaces has no key, and an invisible character is content', () => {
    expect(key('   ')).toBe('');
    expect(key('\u200b')).not.toBe('');
  });
  it('foldedWordingKey keeps the earlier comparison for wording outside the checklist', () => {
    expect(foldedWordingKey('Insurance is in place.')).toBe(foldedWordingKey('insurance is in place'));
    expect(foldedWordingKey('The sponsor’s “equity”')).toBe(foldedWordingKey('The sponsor\'s "equity"'));
    expect(foldedWordingKey('Term – five years')).toBe(foldedWordingKey('Term - five years'));
  });
});

describe('ids', () => {
  it('an item id is the deal plus the key of its wording', () => {
    expect(itemId(D, 'Insurance is in place')).toBe(itemId(D, '  insurance IS in place'));
    expect(itemId(D, 'Insurance is in place.')).not.toBe(itemId(D, 'Insurance is in place'));
    expect(itemId(D, 'Insurance is in place')).not.toBe(itemId('d_01HYYYYYYYYYYYYYYYYYYYYYYY', 'Insurance is in place'));
    expect(itemId(D, 'x')).toMatch(/^i_[0-9a-f]{24}$/);
    expect(itemId(D, 'x')).toBe('i_' + createHash('sha256').update(`${D}\0x`).digest('hex').slice(0, 24));
  });
});

describe('what a deal should hold', () => {
  const firm = list([
    layer('broad', '', ['Insurance is in place', 'The model is audited']),
    layer('product', 'Construction-to-term loan', ['Completion tests are defined', 'INSURANCE is in place']),
    layer('technology', 'Solar', ['Module warranties are at least 10 years']),
  ]);
  it('takes the general list and the lists named by the deal, each wording once, naming every layer that holds it', () => {
    const got = itemsFor(firm, { product: 'constrúction-to-term loan', sector: 'Data centers', technology: '' });
    expect(got.map((x) => x.text)).toEqual(['Insurance is in place', 'The model is audited', 'Completion tests are defined']);
    expect(got[0].from).toEqual([{ layer: 'broad', value: '', rev: 1 }, { layer: 'product', value: 'Construction-to-term loan', rev: 1 }]);   // each with the rev of the list that adds it
  });
  it('a deal with no layers set gets the general list only, and no list at all gives nothing', () => {
    expect(itemsFor(firm, {}).length).toBe(2);
    expect(itemsFor(null, { product: 'x' })).toEqual([]);
    expect(dealLayers({ product: ' ', sector: 'Solar' }).map((l) => l.layer)).toEqual(['broad', 'sector']);
  });
  it('orders items by the firm list, then the rest by when they were added', () => {
    const it = (text: string, at: string, layerName = 'broad') => Item.parse({ id: itemId(D, text), dealId: D, rev: 1, createdAt: at, updatedAt: at, text, from: [{ layer: layerName, value: '' }] });
    const items = [it('A person\'s own', '2026-11-01T00:00:00.000Z', 'deal'), it('Gone from the list', '2026-11-02T00:00:00.000Z'), it('Completion tests are defined', '2026-11-03T00:00:00.000Z', 'product'), it('Insurance is in place', '2026-11-04T00:00:00.000Z')];
    expect(orderItems(items, firm).map((x) => x.text)).toEqual(['Insurance is in place', 'Completion tests are defined', 'Gone from the list', 'A person\'s own']);
  });
});

describe('a deal\'s items from a firm list keep the list\'s own wording', () => {
  it('does not fold quotes, spaces or line breaks', () => {
    const firm = list([layer('broad', '', ['  \u201CQuoted\u201D  item here\n'])]);
    expect(itemsFor(firm, {}).map((i) => i.text)).toEqual(['  \u201CQuoted\u201D  item here\n']);
  });
});

describe('an item\'s matched workstream', () => {
  const withWorkstream = (name: string, items: { text: string; workstream?: string }[]) =>
    ({ ...layer('broad', name, []), items });
  it('goes to the deal with the item, and the first list that holds the wording gives it', () => {
    const firm = list([
      withWorkstream('', [{ text: 'Leases are signed', workstream: 'Real Estate' }, { text: 'No match here' }]),
      { ...layer('product', 'Loan', []), items: [{ text: 'LEASES are signed', workstream: 'Legal' }] },
    ]);
    const got = itemsFor(firm, { product: 'Loan' });
    expect(got.map((x) => x.workstream)).toEqual(['Real Estate', undefined]);
  });
});
