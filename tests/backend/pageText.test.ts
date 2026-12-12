import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// The text of a cited page or cell, for confirming a quote.
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { FA, MODEL, NOTES, folder, idOf, pc, pdfObjects, put, standInConverter, tmp, val } from './docsKit';
import { control } from '../../src/control';
import { confirmQuotes } from '../../src/backend/quoteCheck';
import { pageTextReader } from '../../src/backend/pageText';
import type { Sheet } from '../../src/domain/sheets';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { deferred } from '../fixtures/deferred';

vi.setConfig(processDeadlines('testTimeout'));

vi.mock('../../src/control', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/control')>();
  return { ...original, control: { ...original.control, quotes: { ...original.control.quotes } } };
});

const CSV = 'Lender,Margin\nAcme,"SOFR\n+ 2.5%"\nBeta,3%\n';

const indexAll = async (x: ReturnType<typeof pc>, vdr: string) => {
  val(await x.docs.index('d1', [folder(vdr)]));
  await x.docs.settled('d1');
};

async function legacyRoom(extension: string, withText = true) {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  const doc = `Agreement.${extension}`;
  const bytes = Buffer.from('The margin is SOFR + 2.5%.');
  put(vdr, doc, bytes);
  const text = vi.fn(async (at: string) => fs.readFileSync(at, 'utf8'));
  const { convert } = standInConverter();
  if (withText) convert.text = text;
  const { docs } = pc(root, 'office', undefined, { convert });
  val(await docs.index('d1', [folder(vdr)]));
  await docs.settled('d1');
  const locateQuote = (quote: string) => ({ doc, docId: idOf(bytes), loc: 'p. 2', quote });
  return { docs, locateQuote, text };
}

describe('the text of a cited page or cell', () => {
  const room = async () => {
    const root = tmp();
    const vdr = path.join(root, 'vdr');
    put(vdr, '01 Legal/Credit Agreement.pdf', FA);
    put(vdr, '03 Financial/Model v12.xlsx', MODEL);
    put(vdr, '03 Financial/Notes.docx', NOTES);
    put(vdr, '03 Financial/Debt.csv', CSV);
    const a = pc(root, 'office', undefined, { index: true });
    await indexAll(a, vdr);
    return a;
  };
  it('gives a PDF page its own text', async () => {
    const a = await room();
    expect(await a.docs.pageText('d1', idOf(FA), 'p. 2')).toContain('credit agreement, page 2');
  });
  it('gives a page range the text of every page in it', async () => {
    const a = await room();
    const text = await a.docs.pageText('d1', idOf(FA), 'p. 2-3');
    expect(text).toContain('credit agreement, page 2');
    expect(text).toContain('credit agreement, page 3');
    expect(text).not.toContain('credit agreement, page 1');
  });
  it('confirms a Word quote from the document even if the converted page lacks it', async () => {
    const a = await room();
    const own = { doc: 'Notes.docx', docId: idOf(NOTES), loc: 'p. 3', quote: 'Page three.' };
    const converted = { ...own, quote: 'converted from Notes.docx, page 3' };
    expect(await confirmQuotes([own, converted], 'd1', a.docs.pageText)).toEqual([
      { ...own, quoteConfirmed: true },
      { ...converted, quoteUnconfirmed: true },
    ]);
  });
  it('matches the converted Word page when the control selects PDF text', async () => {
    const a = await room();
    const docId = idOf(NOTES);
    const source = { doc: 'Notes.docx', docId, loc: 'p. 3', quote: 'converted from Notes.docx, page 3' };
    const quotes = control.quotes as { wordText: 'document' | 'pdf' };
    quotes.wordText = 'pdf';
    try {
      expect(await confirmQuotes([source], 'd1', a.docs.pageText)).toEqual([{ ...source, quoteConfirmed: true }]);
    } finally {
      quotes.wordText = 'document';
    }
  });
  it.each(['doc', 'rtf'])('uses the document text for .%s and can switch to its PDF page', async (extension) => {
    const { docs, locateQuote, text } = await legacyRoom(extension);
    const exact = locateQuote('The margin is SOFR + 2.5%.');
    const changed = locateQuote('The margin is SOFR + 3%.');
    const shown = locateQuote(`converted from Agreement.${extension}, page 2`);
    expect(await confirmQuotes([exact, changed, shown], 'd1', docs.pageText)).toEqual([
      { ...exact, quoteConfirmed: true },
      changed,
      shown,
    ]);
    expect(text).toHaveBeenCalledTimes(1);
    const quotes = control.quotes as { wordText: 'document' | 'pdf' };
    quotes.wordText = 'pdf';
    try {
      expect(await confirmQuotes([exact, shown], 'd1', docs.pageText)).toEqual([
        exact,
        { ...shown, quoteConfirmed: true },
      ]);
      expect(text).toHaveBeenCalledTimes(1);
    } finally {
      quotes.wordText = 'document';
    }
  });
  it('keeps converted PowerPoint page text under both Word settings', async () => {
    const root = tmp();
    const converted = put(root, 'converted.pdf', FA);
    const doc = 'Agreement.pptx';
    const original = put(root, doc, 'original file');
    const read = pageTextReader({
      record: (_dealId, docId) => ({ docId, name: doc }),
      locate: async () => original,
      paged: () => true,
      pdfOf: async () => converted,
      discard: () => {},
      sheetsOf: async () => [],
    });
    expect(await read('d1', doc, 'p. 2')).toContain('credit agreement, page 2');
    const quotes = control.quotes as { wordText: 'document' | 'pdf' };
    quotes.wordText = 'pdf';
    try {
      expect(await read('d1', doc, 'p. 2')).toContain('credit agreement, page 2');
    } finally {
      quotes.wordText = 'document';
    }
  });
  it('reads a document once for two sequential asks, and again after a read that failed', async () => {
    const root = tmp();
    const converted = put(root, 'converted.pdf', FA);
    const doc = 'Agreement.pptx';
    const original = put(root, doc, 'original file');
    let conversions = 0;
    let fails = false;
    const read = pageTextReader({
      record: (_dealId, docId) => ({ docId, name: doc }),
      locate: async () => original,
      paged: () => true,
      pdfOf: async () => {
        conversions++;
        if (fails) throw new Error('conversion failed');
        return converted;
      },
      discard: () => {},
      sheetsOf: async () => [],
    });
    await read('d1', doc, 'p. 2');
    await read('d1', doc, 'p. 2');
    expect(conversions).toBe(1);
    fails = true;
    await expect(read('d1', 'Other.pptx', 'p. 1')).rejects.toThrow('conversion failed');
    await expect(read('d1', 'Other.pptx', 'p. 1')).rejects.toThrow('conversion failed');
    expect(conversions).toBe(3);
  });
  it('gives a spreadsheet cell as the file shows it, whatever the case or dollar signs of the place', async () => {
    const a = await room();
    expect(await a.docs.pageText('d1', idOf(MODEL), 'Debt!B3')).toBe('3');
    expect(await a.docs.pageText('d1', idOf(MODEL), 'debt!$C$3')).toBe('4.5');
  });
  it('gives a .csv cell without the file being held whole, quoted line breaks kept', async () => {
    const a = await room();
    expect(await a.docs.pageText('d1', idOf(CSV), 'Sheet1!B2')).toBe('SOFR\n+ 2.5%');
    expect(await a.docs.pageText('d1', idOf(CSV), 'sheet1!$A$3')).toBe('Beta');
    expect(await a.docs.pageText('d1', idOf(CSV), 'Sheet1!C2')).toBeNull();
    expect(await a.docs.pageText('d1', idOf(CSV), 'Other!A1')).toBeNull();
  });
  it('gives nothing for a page, cell, sheet or document that is not there', async () => {
    const a = await room();
    expect(await a.docs.pageText('d1', idOf(FA), 'p. 9')).toBeNull();
    expect(await a.docs.pageText('d1', idOf(MODEL), 'Nope!B3')).toBeNull();
    expect(await a.docs.pageText('d1', idOf(MODEL), 'Debt!Z99')).toBeNull();
    expect(await a.docs.pageText('d1', 'doc_missing', 'p. 1')).toBeNull();
  });
  it('reads a cold workbook once for cells asked at the same time, and again after a read that threw', async () => {
    let reads = 0;
    let failing = true;
    const sheet: Sheet = { name: 'Debt', grid: [['Margin', 'SOFR + 2.5%']] };
    const read = pageTextReader({
      record: (_d, docId) => ({ docId, name: 'Model.xlsx' }),
      locate: async () => '/model.xlsx',
      paged: () => false,
      pdfOf: async (_d, _doc, at) => at,
      discard: () => {},
      sheetsOf: async () => {
        reads++;
        if (failing) throw new Error('busy');
        return [sheet];
      },
    });
    const asks = () => Promise.all(['Debt!A1', 'Debt!B1', 'Debt!A1'].map((cell) => read('d1', 'doc_1', cell)));
    await expect(asks()).rejects.toThrow('busy');
    expect(reads).toBe(1);
    failing = false;
    expect(await asks()).toEqual(['Margin', 'SOFR + 2.5%', 'Margin']);
    expect(reads).toBe(2);
  });
});


function wordReader(root: string) {
  return pageTextReader({
    record: (_dealId, docId) => ({ docId, name: docId }),
    locate: async (_dealId, doc) => path.join(root, doc.name),
    paged: () => true,
    pdfOf: async () => { throw new Error('no converted copy'); },
    discard: () => {},
    sheetsOf: async () => [],
  });
}

describe('Word quote checks through the file reader', () => {
  it.each(['doc', 'rtf'])('asks again after a failed .%s read and confirms the quote', async (extension) => {
    const { docs, locateQuote, text } = await legacyRoom(extension);
    const source = locateQuote('The margin is SOFR + 2.5%.');
    text.mockRejectedValueOnce(new Error('the file could not be read'));
    expect(await confirmQuotes([source], 'd1', docs.pageText)).toEqual([{ ...source, quoteConfirmed: true }]);
    expect(text).toHaveBeenCalledTimes(2);
  });

  it.each(['doc', 'rtf'])('marks a .%s quote unchecked, and tells why, when every read fails', async (extension) => {
    const { docs, locateQuote, text } = await legacyRoom(extension);
    const source = locateQuote('The margin is SOFR + 2.5%.');
    text.mockRejectedValue(new Error('the file could not be read'));
    const told: unknown[] = [];
    const result = await confirmQuotes([source, source], 'd1', docs.pageText, (_cited, error) => told.push(error));
    expect(result).toEqual([{ ...source, quoteUnchecked: true }, { ...source, quoteUnchecked: true }]);
    expect(text).toHaveBeenCalledTimes(control.limits.aiRetries + 1);
    // each try's error is told, once for the one read the two citations share
    expect(told).toHaveLength(control.limits.aiRetries + 1);
    expect(String(told[0])).toContain('the file could not be read');
  });

  it.each(['doc', 'rtf'])('marks a .%s quote unchecked without a converter text reader', async (extension) => {
    const { docs, locateQuote } = await legacyRoom(extension, false);
    const source = locateQuote(`converted from Agreement.${extension}, page 2`);
    expect(await confirmQuotes([source], 'd1', docs.pageText)).toEqual([{ ...source, quoteUnchecked: true }]);
  });

  it.each(['non-ZIP bytes', 'truncated Word XML'])('retries a .docm with %s when it can be read', async (damage) => {
    const root = tmp();
    const damaged = damage === 'non-ZIP bytes'
      ? 'not a zip'
      : fs.readFileSync(path.join(__dirname, 'fixtures', 'TruncatedWord.docx'));
    const file = put(root, 'Notes.docm', damaged);
    const reader = wordReader(root);
    const source = { doc: 'Notes.docm', docId: 'Notes.docm', loc: 'p. 1', quote: 'Page one of the notes.' };
    expect(await confirmQuotes([source], 'd1', reader)).toEqual([{ ...source, quoteUnchecked: true }]);
    fs.writeFileSync(file, NOTES);
    expect(await confirmQuotes([source], 'd1', reader)).toEqual([{ ...source, quoteConfirmed: true }]);
  });

  it('keeps the quoted tracked deletion and marks it unconfirmed', async () => {
    const root = tmp();
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'Tracked.docx'), path.join(root, 'Tracked.docx'));
    const source = { doc: 'Tracked.docx', docId: 'Tracked.docx', loc: 'p. 1', quote: 'The lock-up ratio is 1.10x' };
    expect(await confirmQuotes([source], 'd1', wordReader(root))).toEqual([{ ...source, quoteUnconfirmed: true }]);
  });

  it('keeps quotes with automatic numbering or tabs and marks them unconfirmed', async () => {
    const doc = 'QuoteNumbering.docx';
    const root = tmp();
    fs.copyFileSync(path.join(__dirname, 'fixtures', doc), path.join(root, doc));
    const numbered = { doc, docId: doc, loc: 'p. 1', quote: '1. Interest' };
    const tabbed = { ...numbered, quote: 'Interest\tSOFR + 2.5%.' };
    const words = { ...numbered, quote: 'SOFR + 2.5%.' };
    expect(await confirmQuotes([numbered, tabbed, words], 'd1', wordReader(root))).toEqual([
      { ...numbered, quoteUnconfirmed: true },
      { ...tabbed, quoteUnconfirmed: true },
      { ...words, quoteConfirmed: true },
    ]);
  });

  it('checks 2,000 citations over 200 Word files and reads each file once across its pages', async () => {
    const root = tmp();
    const docs = Array.from({ length: 200 }, (_, index) => `Notes ${index}.docx`);
    for (const doc of docs) put(root, doc, NOTES);
    const sources = Array.from({ length: 2000 }, (_, index) => {
      const doc = docs[index % docs.length];
      return {
        doc,
        docId: doc,
        loc: `p. ${1 + Math.floor(index / docs.length) % 3}`,
        quote: index < 1800 ? 'Page three.' : 'A fourth page.',
      };
    });
    const reads = vi.spyOn(fs, 'readFileSync');
    try {
      const checked = await confirmQuotes(sources, 'd1', wordReader(root));
      expect(checked.filter((source) => source.quoteConfirmed)).toHaveLength(1800);
      expect(checked.filter((source) => source.quoteUnconfirmed)).toHaveLength(200);
      expect(reads.mock.calls.map(([file]) => file)).toEqual(docs.map((doc) => path.join(root, doc)));
    } finally {
      reads.mockRestore();
    }
  });
});

function readSheetCells(sheetsOf: () => Promise<Sheet[]>) {
  return pageTextReader({
    record: (_dealId, docId) => ({ docId, name: 'Terms.xlsx' }),
    locate: async () => 'Terms.xlsx',
    paged: () => false,
    pdfOf: async () => 'unused.pdf',
    discard: () => {},
    sheetsOf,
  });
}

it('notes a failed shared page read once and retries it for the next caller', async () => {
  const started = deferred<void>();
  const pending = deferred<Sheet[]>();
  const sheets = [{ name: 'Terms', grid: [['Margin']] }];
  const sheetsOf = vi.fn(async () => sheets).mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  const read = readSheetCells(sheetsOf);
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const reads = Promise.allSettled([read('deal', 'doc', 'Terms!A1'), read('deal', 'doc', 'Terms!A1')]);
    await started.promise;
    const failure = new Error('Workbook temporarily unavailable');
    pending.reject(failure);
    expect(await reads).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'rejected', reason: failure },
    ]);
    expect(notes).toEqual([{ what: 'reading the text of a page', text: failure.message }]);
    expect(await read('deal', 'doc', 'Terms!A1')).toBe('Margin');
    expect(sheetsOf).toHaveBeenCalledTimes(2);
  } finally {
    installErrorNotes(undefined);
  }
});

it('keeps a page read longer after a cache hit', async () => {
  let loads = 0;
  const read = readSheetCells(async () => [{ name: 'Terms', grid: [[String(++loads)]] }]);
  const first = () => read('deal', 'first', 'Terms!A1');
  expect(await first()).toBe('1');
  for (let index = 1; index < control.limits.openPdfsKept; index++) {
    await read('deal', `workbook-${index}`, 'Terms!A1');
  }
  expect(await first()).toBe('1');
  await read('deal', 'new-workbook', 'Terms!A1');
  expect(await first()).toBe('1');
  const nextLoad = String(loads + 1);
  expect(await read('deal', 'workbook-1', 'Terms!A1')).toBe(nextLoad);
});
it('shares whole PDF and citation reads by ID, retaining a blank page position', async () => {
  const stream = 'BT /F1 12 Tf 72 720 Td (Third) Tj ET';
  const bytes = pdfObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ]);
  const indexedPdfBytes = vi.fn(async () => bytes);
  const read = pageTextReader({
    record: (_deal, docId) => ({ docId, name: 'Report.pdf' }),
    locate: async () => 'report.pdf',
    paged: () => true,
    pdfOf: async (_deal, _doc, at) => at,
    indexedPdfBytes,
    discard: () => {},
    sheetsOf: async () => [],
  });
  expect(await read.wholeDocumentText('deal', 'pdf')).toEqual({ text: '\n\nThird', pages: ['', '', 'Third'] });
  expect(await read('deal', 'pdf', 'p. 3')).toBe('Third');
  expect(await read('deal', 'pdf', 'p. 2')).toBe('');
  expect(await read('deal', 'other', 'p. 3')).toBe('Third');
  expect(indexedPdfBytes).toHaveBeenCalledTimes(2);
});

it('shares unpaginated Word text with citation reads and supplies no synthetic coverage', async () => {
  const file = put(tmp(), 'Notes.docx', NOTES);
  const withVerifiedFile = vi.fn(async (_doc, at, read) => read(at));
  const reader = pageTextReader({
    record: (_deal, docId) => docId === 'word' ? { docId, name: 'Notes.docx' } : undefined,
    locate: async () => file,
    paged: () => true,
    pdfOf: async () => { throw new Error('unexpected conversion'); },
    withVerifiedFile,
    discard: () => {},
    sheetsOf: async () => [],
  });
  expect(await reader.wholeDocumentText('deal', 'word')).toEqual({
    text: expect.stringContaining('Page three.'), pages: null,
  });
  expect(await reader('deal', 'word', 'p. 2')).toContain('Page three.');
  expect(await reader.wholeDocumentText('deal', 'missing')).toBeNull();
  expect(withVerifiedFile).toHaveBeenCalledTimes(1);
});

it.each(['pdf', 'no converter', 'incomplete', 'failed', 'empty complete'])(
  'reads family markup with %s', async (kind) => {
    const root = tmp();
    const vdr = path.join(root, 'vdr');
    const isPdf = kind === 'pdf';
    const bytes = isPdf ? pdfObjects([
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    ]) : NOTES;
    put(vdr, isPdf ? 'Notes.pdf' : 'Notes.docx', bytes);
    const { convert } = standInConverter();
    if (kind !== 'no converter') {
      convert.changes = async () => {
        if (kind === 'failed') throw new Error('converter busy');
        return { complete: kind !== 'incomplete', tracked: 0, passages: [] };
      };
    }
    const { docs } = pc(root, 'office', undefined, { convert });
    val(await docs.index('d1', [folder(vdr)]));
    await docs.settled('d1');
    const result = docs.familyMarkup('d1', idOf(bytes));
    if (kind === 'failed') {
      await expect(result).rejects.toThrow('converter busy');
      expect(await docs.changes('d1', idOf(bytes))).toMatchObject({
        ok: false, error: { message: expect.stringContaining('converter busy') },
      });
    } else {
      const markup = kind === 'empty complete' ? { complete: true, tracked: 0, passages: [] } : null;
      await expect(result).resolves.toEqual(markup);
    }
  },
);
