// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { docIdFor } from '../../src/domain/documentId';
import { ok } from '../../src/domain/result';
import { sha256 } from '../../src/domain/sha256';
import { MissingSourceRead } from '../../src/backend/presence';
import { rereadSource, sourcePresent } from '../../src/backend/sourceReread';
import { wantedWorkbook } from '../../src/backend/modelSourceLoading';
import { workbookPageText } from '../../src/backend/modelDocuments';
import type { SourceRecord } from '../../src/backend/sourceRecord';
import type { WantedDoc } from '../../src/backend/storeKeeper';

const text = (value: string) => new TextEncoder().encode(value);
const base = (name = 'Model.xlsx'): WantedDoc => ({ docId: 'doc_a', name, read: () => text('workbook bytes') });
const docs = (found?: WantedDoc) => ({
  wanted: async () => found ? [found] : [],
  wantedPreview: ({ docId, doc }: { docId: string; doc: string }, bytes: Uint8Array) =>
    ({ docId, name: doc, read: () => bytes }),
});
const page = (value: string) => ({ text: value, remaining: [], partial: true, range: undefined });
const deal: SourceRecord = { from: { dealId: 'd1' }, docId: 'doc_a' };

describe('a stored file is read again from its source', () => {
  it('a deal document is confirmed on this PC before its bytes are read', async () => {
    let confirmed = false;
    const found: WantedDoc = {
      ...base('Credit Agreement.pdf'),
      confirm: async () => { confirmed = true; return { present: [], missing: [] }; },
      read: () => { if (!confirmed) throw new MissingSourceRead('Credit Agreement.pdf'); return text('bytes'); },
    };
    const again = await rereadSource(docs(found) as never, undefined)(deal);
    expect(new TextDecoder().decode(await again.read())).toBe('bytes');
  });

  it('a deal document the confirmation finds gone from this PC is a missing source', async () => {
    const found: WantedDoc = {
      ...base(), confirm: async () => ({ present: [], missing: [{ docId: 'doc_a', reason: 'It left this PC.' }] }),
    };
    await expect(rereadSource(docs(found) as never, undefined)(deal)).rejects.toBeInstanceOf(MissingSourceRead);
  });

  it('a source is present when it can be confirmed, and no bytes are read', async () => {
    const found: WantedDoc = {
      ...base(), confirm: async () => ({ present: [], missing: [] }),
      read: () => { throw new Error('the bytes were read'); },
    };
    await expect(sourcePresent(docs(found) as never)(deal)).resolves.toBeUndefined();
  });

  it('a source the confirmation finds gone is not present', async () => {
    const found: WantedDoc = {
      ...base(), confirm: async () => ({ present: [], missing: [{ docId: 'doc_a', reason: 'It left this PC.' }] }),
    };
    await expect(sourcePresent(docs(found) as never)(deal)).rejects.toBeInstanceOf(MissingSourceRead);
  });

  it('an outline-only workbook upload keeps its source and is read again the same way', async () => {
    const outline = page('outline of a workbook with a row wider than the budget');
    const sent = wantedWorkbook({ ...base(), source: deal }, outline as never);
    expect(sent.source?.workbook).toEqual({ textHash: sha256(text(outline.text)) });
    const again = await rereadSource(docs(base()) as never, async () => ok(outline) as never)(sent.source!);
    expect(new TextDecoder().decode(await again.read())).toBe(outline.text);
  });

  it('a partial workbook sent with its remainder footer is read again to the same text', async () => {
    const cut = { text: 'rows 1-40', remaining: [{ sheet: 'Debt', rows: [41, 90] }], partial: true, range: undefined };
    const projected = { ...cut, text: workbookPageText(cut as never) };
    const sent = wantedWorkbook({ ...base(), source: deal }, projected as never);
    const again = await rereadSource(docs(base()) as never, async () => ok(cut) as never)(sent.source!);
    expect(new TextDecoder().decode(await again.read())).toBe(projected.text);
  });

  it('a deal document comes back through the deal', async () => {
    const found = base('Credit Agreement.pdf');
    expect(await rereadSource(docs(found) as never, undefined)(deal)).toBe(found);
  });

  it('a deal document that left the deal is a missing source', async () => {
    await expect(rereadSource(docs() as never, undefined)(deal)).rejects.toBeInstanceOf(MissingSourceRead);
  });

  it('a section is its own file, keyed by its pages', async () => {
    const section = { from: 2, to: 4 };
    const again = await rereadSource(docs(base('A.pdf')) as never, undefined)({ ...deal, section });
    expect(again.variant).toBe(sha256(text('pages 2-4')));
  });

  it('a workbook page is read again at its range and must still say the same', async () => {
    const shown = 'Sheet "A"\n1\t2';
    const range = { first: 1, last: 2 };
    const record = {
      ...deal,
      workbook: { sheet: 'A', rows: range, columns: range, textHash: sha256(text(shown)) },
    };
    const seen: unknown[] = [];
    const prepare = async (_file: unknown, options?: unknown) => { seen.push(options); return ok(page(shown)); };
    const again = await rereadSource(docs(base()) as never, prepare as never)(record);
    expect(seen).toEqual([{ sheet: 'A', rows: range, columns: range }]);
    expect(again.read()).toEqual(text(shown));
    const changed = async () => ok(page('Sheet "A"\n1\t3'));
    const reread = rereadSource(docs(base()) as never, changed as never);
    await expect(reread(record)).rejects.toBeInstanceOf(MissingSourceRead);
  });

  it('a whole workbook is read with no range', async () => {
    const whole = 'whole text';
    const seen: unknown[] = [];
    const prepare = async (_file: unknown, options?: unknown) => { seen.push(options); return ok(page(whole)); };
    const record = { ...deal, workbook: { textHash: sha256(text(whole)) } };
    await rereadSource(docs(base()) as never, prepare as never)(record);
    expect(seen).toEqual([undefined]);
  });

  it('a preview file must still be the file previewed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reread-'));
    try {
      const file = path.join(dir, 'preview.txt');
      fs.writeFileSync(file, 'the list');
      const docId = docIdFor(sha256(text('the list')));
      const record: SourceRecord = { from: { file, name: 'List.txt' }, docId };
      const again = await rereadSource(docs() as never, undefined)(record);
      expect(again.read()).toEqual(text('the list'));
      fs.writeFileSync(file, 'another list');
      await expect(rereadSource(docs() as never, undefined)(record)).rejects.toBeInstanceOf(MissingSourceRead);
      fs.rmSync(file);
      await expect(rereadSource(docs() as never, undefined)(record)).rejects.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
