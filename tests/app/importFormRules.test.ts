// @vitest-environment node
// What the import preview shows and how many unread names are spelled out (#1402).
import { describe, expect, it } from 'vitest';
import { IMPORT_FIELDS, type Mapping } from '../../src/domain/importExport';
import { previewFields, unreadSummary, UNREAD_NAMED } from '../../src/app/qaImport';

const unread = (count: number) => Array.from({ length: count }, (_, i) => `Unread ${i}`);

describe('preview columns', () => {
  const mapped = (fields: string[]) => Object.fromEntries(fields.map((field) => [field, 0])) as unknown as Mapping;
  it('leaves out the number and the unmapped columns', () => {
    const all = IMPORT_FIELDS.map(([field]) => field);
    const shown = previewFields(mapped(all)).map(([field]) => field);
    expect(shown).toEqual(all.filter((field) => field !== 'n'));
    expect(previewFields(mapped(['n']))).toEqual([]);
    expect(previewFields({} as Mapping)).toEqual([]);
  });
});

describe('unread names', () => {
  it('names eight', () => expect(UNREAD_NAMED).toBe(8));
  it('says nothing for none', () => expect(unreadSummary([])).toBe(''));
  it.each([[1], [8], [9], [10], [300]])('%i names', (count) => {
    const more = count - 8;
    const named = unread(Math.min(count, 8)).join(' · ');
    expect(unreadSummary(unread(count))).toBe(more > 0 ? `${named} · and ${more} more` : named);
  });
});
