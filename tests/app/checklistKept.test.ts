// @vitest-environment node
// The checklist import as kept on this PC: what can be shown again, and what a paste or a list writes over
// (#381, #951).
import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import {
  keepChecklistImport, readKeptChecklist, type ChecklistChoices, type ChecklistKept,
} from '../../src/app/checklistKept';
import { importKey, initializeKeptImports, keepImport, keptImport, keptImportsReady } from '../../src/app/keptImports';
import type { ImportTable } from '../../src/app/transfer';
import { ok } from '../../src/domain/result';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { proposeLayout, readImportBytes } from '../../src/app/transfer';
import { recoveryApp } from './recoveryKit';

const key = importKey.checklist();
const items = portfolioQuestions().slice(0, 2_000);
const choices: ChecklistChoices = {
  mapping: { item: 0, section: null }, layer: 'broad', name: 'Portfolio diligence', askReword: false, askSame: false,
  shown: false, askedFor: '', useReword: new Set([3]), remove: new Set(), readFailed: '', byColumns: true,
  bringIn: new Set(),
};
const table = {
  name: 'list.csv', columns: ['Item'], rows: items.map((item) => [item]), bytes: new Uint8Array(4),
} as unknown as ImportTable;
const whole: ChecklistKept & { paste: string } = {
  paste: '', table, text: null, reads: null, review: null, choices,
};

beforeEach(async () => {
  initializeKeptImports(new MemoryKeptImports());
  await keptImportsReady;
});

describe('reading a kept checklist import', () => {
  it('shows a whole one, opens fresh past nothing kept, and ignores what is kept when asked to start fresh', () => {
    expect(readKeptChecklist(key, false)).toEqual({ left: null, unreadable: false });
    keepImport(key, { ...whole });
    expect(readKeptChecklist(key, false)).toEqual({ left: whole, unreadable: false });
    expect(readKeptChecklist(key, true)).toEqual({ left: null, unreadable: false });
  });

  it.each([
    ['a layer that is not a layer', { ...whole, choices: { ...choices, layer: 'not-a-layer' } }],
    ['marks that are not sets', { ...whole, choices: { ...choices, useReword: [3] } }],
    ['bytes that are not bytes', { ...whole, table: { ...table, bytes: [1, 2] } }],
    ['a review without its lists', { ...whole, review: { items: [], rewords: [], asked: {} } }],
    ['a paste that is not text', { ...whole, paste: 42 }],
    ['text without its accepted source', { ...whole, text: { name: 'list.txt', lines: ['Item'] } }],
    ['lines that are not a list', { ...whole, text: { name: 'list.docx', raw: 'Item', lines: 'Item' } }],
    ['reads that are not a reading', { ...whole, reads: [] }],
    ['a bare map of classifications', { ...whole, reads: new Map([[1, { n: 1, k: 'item' }]]) }],
  ])('opens fresh past %s, saying it could not be shown', (_, damaged) => {
    keepImport(key, damaged);
    expect(readKeptChecklist(key, false)).toEqual({ left: null, unreadable: true });
  });
});

describe('keeping the checklist import as it changes', () => {
  it('writes a list over whole and stops setting aside', () => {
    keepImport(key, { paste: 'An earlier paste', headingDraft: '3' });
    expect(keepChecklistImport(key, whole, true)).toBe(false);
    expect(keptImport(key)).toMatchObject({ table, choices, paste: '' });
  });

  it('leaves a set-aside import as it is until something is typed, then replaces all of it', () => {
    const unreadable = { ...whole, choices: { ...choices, layer: 'not-a-layer' }, headingDraft: '2' };
    keepImport(key, unreadable);
    const blank = { ...whole, table: null, paste: '  ' };
    expect(keepChecklistImport(key, blank, true)).toBe(true);
    expect(keptImport(key)).toEqual(unreadable);
    const typed = { ...blank, paste: items.slice(0, 50).join('\n') };
    expect(keepChecklistImport(key, typed, true)).toBe(false);
    expect(keptImport(key)).toEqual({
      paste: typed.paste, table: null, text: null, reads: null, review: null, choices: undefined, headingDraft: null,
    });
  });

  it('keeps a paste alone only once something is typed or a paste was kept', () => {
    const blank = { ...whole, table: null, paste: '' };
    expect(keepChecklistImport(key, blank, false)).toBe(false);
    expect(keptImport(key)).toBeUndefined();
    expect(keepChecklistImport(key, { ...blank, paste: 'Corporate records' }, false)).toBe(false);
    expect(keptImport(key)).toEqual({ paste: 'Corporate records' });
    expect(keepChecklistImport(key, blank, false)).toBe(false);
    expect(keptImport(key)).toEqual({ paste: '' });
  });
});

describe('a kept checklist import written by the current code', () => {
  it('is read back as readable, with its accepted source and reading, not set aside (#1657)', () => {
    const lines = items.map((item) => `  ${item}  `);
    const text = { name: 'list.txt', raw: lines.join('\n'), lines };
    const reads = { reads: new Map(lines.map((_, i) => [i + 1, { n: i + 1, k: 'item' as const }])) };
    keepChecklistImport(key, { ...whole, table: null, text, reads }, false);
    const kept = readKeptChecklist(key, false);
    expect(kept.unreadable).toBe(false);
    expect(kept.left).toMatchObject({ text, reads });
  });

  it('reads back a table the importer built, before and after its layout is proposed (#1657)', async () => {
    const app = recoveryApp();
    const csv = ['Item', ...items].join('\n');
    const read = await readImportBytes(app.store, 'list.csv', new TextEncoder().encode(csv));
    if (!read.ok) throw new Error(read.error.message);
    app.store.services.ai.layout = async () => ok({
      sheet: read.value.sheet, headerRow: 1, fields: { text: 'Item' },
    });
    const proposed = await proposeLayout(app.store, read.value);
    expect(proposed.ok, proposed.ok ? undefined : proposed.error.message).toBe(true);
    if (!proposed.ok) throw new Error(proposed.error.message);
    for (const built of [read.value, proposed.value]) {
      keepChecklistImport(key, { ...whole, table: built }, false);
      expect(readKeptChecklist(key, false).unreadable).toBe(false);
      expect(readKeptChecklist(key, false).left?.table?.rows).toHaveLength(items.length);
    }
  });
});
