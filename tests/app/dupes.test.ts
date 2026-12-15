import { describe, it, expect } from 'vitest';
import { Deal } from '../../src/domain/model';
import { likelyTwin, twinSimilarities } from '../../src/app/dupes';

const at = (day: number) => new Date(Date.UTC(2026, 10, day)).toISOString();
const deal = (n: number, name: string, counterparty = '', folders: string[] = [], day = 1) => Deal.parse({ id: `d_${String(n).padStart(26, '0')}`, rev: 0, createdAt: at(day), updatedAt: at(day), name, counterparty, folders: folders.map((path) => ({ path, label: 'VDR', files: 10, size: '1 MB', indexed: 10, reviewed: 0 })) });
/** a team's worth of deals, many of them sharing a code name, as deals do */
const deals = () => {
  const list = Array.from({ length: 300 }, (_, i) => deal(i + 10, `Project ${['Lucerne', 'Proseware', 'Bellows', 'Nod'][i % 4]} ${Math.floor(i / 4)}`, `Sponsor ${i % 17}`, [`\\\\fs\\deals\\${i}\\VDR`], 1 + (i % 28)));
  list.push(deal(1, 'Project Lucerne', 'Northwind Partners', ['\\\\fs\\deals\\lucerne\\VDR'], 2), deal(2, 'Project Lucerne', 'Litware Capital', [], 9));
  return Object.fromEntries(list.map((d) => [d.id, d]));
};
const room = (dealId: string, matched = 188) => ({ dealId, files: 200, matched });

describe('a likely duplicate deal', () => {
  it('never takes a shared name alone, or a shared folder, for a duplicate', () => {
    expect(likelyTwin({ deals: deals() }, { name: 'Lucerne' })).toBeNull();
    expect(likelyTwin({ deals: deals() }, { name: 'Lucerne', counterparty: 'Someone new' })).toBeNull();
    expect(likelyTwin({ deals: deals() }, { name: 'Proseware', counterparty: 'Northwind Partners' })).toBeNull();   // the counterparty of another deal, not of a Proseware
  });
  it('matches capitals and trims edge spaces in both fields', () => {
    const twin = likelyTwin({ deals: deals() }, { name: ' project LUCERNE ', counterparty: ' NORTHWIND PARTNERS ' });
    expect(twin).toMatchObject({ named: true, deal: { counterparty: 'Northwind Partners' } });
    expect(twin?.room).toBeUndefined();
  });

  it.each(['LUCERNE', 'lucerne'])('matches the accented deal name Lucérne with %s', (name) => {
    const existing = deal(1, 'Project Lucérne', 'Acme');
    expect(likelyTwin({ deals: { [existing.id]: existing } }, { name, counterparty: 'Acme' }))
      .toMatchObject({ named: true, deal: { id: existing.id } });
  });

  it.each([
    { name: 'Project  Lucerne', counterparty: 'Acme' },
    { name: 'Lucerne.', counterparty: 'Acme' },
    { name: 'Lucerne', counterparty: 'Acme.' },
    { name: 'Lucerne', counterparty: 'South Capital' },
  ])('keeps distinct names or counterparties apart: $name / $counterparty', (wanted) => {
    const existing = deal(1, 'Project Lucerne', 'Acme');
    expect(likelyTwin({ deals: { [existing.id]: existing } }, wanted)).toBeNull();
  });

  it('keeps internal spacing significant in the counterparty', () => {
    const existing = deal(1, 'Project Lucerne', 'North Capital');
    const wanted = { name: 'Lucerne', counterparty: 'North  Capital' };
    expect(likelyTwin({ deals: { [existing.id]: existing } }, wanted)).toBeNull();
  });

  it.each([undefined, '', '   '])('never names a match with blank wanted counterparty %j', (counterparty) => {
    const existing = deal(1, 'Project Lucerne');
    const state = { deals: { [existing.id]: existing } };
    const wanted = { name: 'Lucerne', counterparty };
    expect(likelyTwin(state, wanted)).toBeNull();
    expect(likelyTwin(state, wanted, [room(existing.id)])).toMatchObject({ named: false });
  });

  it('finds the matching counterparty among 2,001 deals with spelling variants', () => {
    const variants = ['Project Lucérne', 'PROJECT LUCERNE', 'Project lucerne'];
    const list = Array.from({ length: 2_000 }, (_, index) =>
      deal(index + 10, variants[index % variants.length], `Sponsor ${index + 2}`));
    const existing = deal(1, 'Project Lucerne', 'Sponsór 1');
    list.push(existing);
    const state = { deals: Object.fromEntries(list.map((entry) => [entry.id, entry])) };
    const wanted = { name: 'LUCERNE', counterparty: 'sponsor 1' };
    expect(likelyTwin(state, wanted)).toMatchObject({ named: true, deal: { id: existing.id } });
  });

  it('puts the data room first, and the closest data room among several', () => {
    const d = deals(); const ids = Object.keys(d);
    const t = likelyTwin({ deals: d }, { name: 'Lucerne', counterparty: 'Northwind Partners' }, [room(ids[5], 150), room(ids[7], 190)]);
    expect(t?.deal.id).toBe(ids[7]); expect(t?.room?.matched).toBe(190); expect(t?.named).toBe(false);
    const both = likelyTwin({ deals: d }, { name: 'Lucerne', counterparty: 'Northwind Partners' }, [room('d_00000000000000000000000001')]);
    expect(both).toMatchObject({ named: true, room: { matched: 188 } });
  });
});

describe('duplicate-deal similarities', () => {
  it('reports the document overlap and preserves the stored details for a room-only match', () => {
    const existing = { ...deal(1, 'Project Lucerne'), technology: '  Solar PV  ' };
    const twin = { deal: existing, named: false, room: room(existing.id) };
    expect(twinSimilarities(twin, { technology: 'Wind  Onshore' })).toEqual({
      counterparty: '',
      newCounterparty: '',
      createdAt: at(1),
      structure: '',
      newStructure: '',
      sector: '',
      newSector: '',
      technology: '  Solar PV  ',
      newTechnology: 'Wind  Onshore',
      documentsMatched: 188,
      documentsInExistingRoom: 188,
      documentsInNewFolders: 200,
    });
  });

  it('shows both deals\' structure and sector, and a partial overlap for a twin found by name', () => {
    const existing = { ...deal(1, 'Project Lucerne', 'North Capital'), product: 'Merchant', sector: 'Energy' };
    const twin = { deal: existing, named: true };
    const overlap = { dealId: existing.id, files: 200, matched: 3, documents: 10 };
    expect(twinSimilarities(twin, { counterparty: 'North Capital', product: 'Tolling', sector: 'Power' }, overlap))
      .toMatchObject({
        newCounterparty: 'North Capital', structure: 'Merchant', newStructure: 'Tolling', sector: 'Energy',
        newSector: 'Power', documentsMatched: 3, documentsInExistingRoom: 10, documentsInNewFolders: 200,
      });
    const another = { ...overlap, dealId: 'another deal' };
    expect(twinSimilarities(twin, {}, another)).toMatchObject({ documentsMatched: null });
  });

  it('reports unknown document counts when no room was compared', () => {
    const twin = { deal: deal(1, 'Project Lucerne', 'North Capital'), named: true };
    expect(twinSimilarities(twin, {})).toMatchObject({
      documentsMatched: null,
      documentsInNewFolders: null,
    });
  });
});
