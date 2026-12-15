import { expect, it } from 'vitest';
import { twinImpactLines } from '../../src/cli/twinImpact';

const twin = {
  counterparty: 'North Capital', newCounterparty: 'North Capital', createdAt: '2026-11-02T12:30:00.000Z',
  structure: '', newStructure: 'Merchant', sector: 'Energy', newSector: '', technology: 'Solar PV',
  newTechnology: 'Wind', documentsMatched: 3, documentsInExistingRoom: 10, documentsInNewFolders: 163,
};

it('labels each similarity with the existing and the new value, quoting values so a blank stays visible', () => {
  expect(twinImpactLines({ twin })).toEqual([
    '  Counterparty: existing "North Capital", new "North Capital"',
    '  Structure: existing "", new "Merchant"',
    '  Sector: existing "Energy", new ""',
    '  Technology: existing "Solar PV", new "Wind"',
    '  Created: 2026-11-02T12:30:00.000Z',
    '  Documents with the same name and size: 3 of the existing deal\'s 10 (the new folders hold 163 files)',
  ]);
});

it('says so when the folders were not compared, and when the existing deal has no data-room documents', () => {
  const documents = (line: string | undefined) => line?.trim();
  const notCompared = { ...twin, documentsMatched: null, documentsInExistingRoom: null, documentsInNewFolders: null };
  expect(documents(twinImpactLines({ twin: notCompared })?.at(-1)))
    .toBe('Documents with the same name and size: not compared');
  const none = { ...twin, documentsMatched: 0, documentsInExistingRoom: 0 };
  expect(documents(twinImpactLines({ twin: none })?.at(-1)))
    .toBe('Documents with the same name and size: the existing deal has no data-room documents'
      + ' (the new folders hold 163 files)');
  const zero = { ...twin, documentsMatched: 0 };
  expect(documents(twinImpactLines({ twin: zero })?.at(-1)))
    .toBe('Documents with the same name and size: 0 of the existing deal\'s 10 (the new folders hold 163 files)');
});

it('escapes control characters so a deal\'s own text stays on its line', () => {
  const lines = twinImpactLines({ twin: { ...twin, sector: 'Energy\nInjected: line', newSector: 'a\u202Eb\\' } });
  expect(lines?.[2]).toBe('  Sector: existing "Energy\\nInjected: line", new "a\u202Eb\\\\"');
});

it('keeps where each value ends when the text holds quotes', () => {
  const split = (counterparty: string, newCounterparty: string) =>
    twinImpactLines({ twin: { ...twin, counterparty, newCounterparty } })?.[0];
  expect(split('x', 'y", new "z')).not.toBe(split('x", new "y', 'z'));
  expect(split('x", new "y', 'z')).toBe('  Counterparty: existing "x\\", new \\"y", new "z"');
});

it('leaves any other impact to the caller', () => {
  expect(twinImpactLines({ path: 'D:/Deals' })).toBeUndefined();
  expect(twinImpactLines(undefined)).toBeUndefined();
});
