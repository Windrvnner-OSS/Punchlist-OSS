import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { enableMeaningSearch, dealId, setup, saveDeal } from './meaningIngestKit';
import { wordPart } from './fixtures/officeParts';
import path from 'node:path';
import fs from 'node:fs';
import { deferred } from '../fixtures/deferred';
import { commentWorkbook } from './fixtures/commentWorkbook';
import { expect, it, vi } from 'vitest';
import * as conversion from '../../src/backend/convert';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { testWordIndex } from './wordIndexKit';
import { StandInService } from '../../src/backend/service';
import { folder, idOf, pdf, pdfObjects, put, standInConverter, val } from './docsKit';
import { deckWithComments, deckWithNotes, wordWithComments, zipOf } from './fixtures/zipOf';
import * as office from '../../src/backend/officeText';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

function multilinePdf(): Uint8Array {
  const first = 'BT /F1 12 Tf 16 TL 72 720 Td (Terms) Tj T* (Debt) Tj T* (Cash) Tj T* (Rates) Tj T* (End) Tj ET';
  const second = 'BT /F1 12 Tf 72 720 Td (Collateral) Tj ET';
  return pdfObjects([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
    `<< /Length ${first.length} >>\nstream\n${first}\nendstream`,
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R >>',
    `<< /Length ${second.length} >>\nstream\n${second}\nendstream`,
  ]);
}

it.each(['room', 'attachment'])('keeps PDF meaning windows within each page (%s)', async (source) => {
  const fixture = setup();
  const bytes = multilinePdf();
  const name = 'Credit.pdf';
  if (source === 'room') {
    put(fixture.room, name, bytes);
    await fixture.index();
  } else {
    val(await fixture.docs.attach(dealId, { name, bytes }));
  }

  expect(fixture.docs.records(dealId)[0]?.words).toEqual(
    expect.arrayContaining(['term', 'debt', 'cash', 'rate', 'end', 'collateral']),
  );
  expect(fixture.windows()).toEqual(['Terms Debt Cash', 'Cash Rates End', 'End', 'Collateral']);
});

it('shares one full PDF extraction and keeps the final page and conversion annotations', async () => {
  const standIn = standInConverter();
  const convert = Object.assign(
    async (...args: Parameters<conversion.Converter>) => {
      if (args[3]) args[3].commentText = 'Conversion annotation';
      return standIn.convert(...args);
    }, { id: 'test-converter' },
  );
  const fixture = setup({ convert });
  const look = vi.spyOn(conversion, 'pdfLook');
  const original = pdf('Credit facility', 145);
  put(fixture.room, 'Credit.pdf', original);
  put(fixture.room, 'Board minutes.doc', 'legacy Word bytes');
  await fixture.index();
  expect(look.mock.calls.map(([, limit]) => limit)).toEqual([Infinity, Infinity]);
  expect(standIn.calls).toEqual(['Board minutes.doc']);
  expect(fixture.windows()).toEqual(expect.arrayContaining(['Credit facility, page 145', 'Conversion annotation']));
  expect(await fixture.meaning.needs(dealId, idOf(original), 1)).toBe(false);
  expect(val(await fixture.backend.ai.rankDocuments!(dealId, 'Credit')).meaningIndex).toEqual({
    serving: 'small', indexed: 2, total: 2, unembedded: 0,
  });
});

it('saves words after inference failure', async () => {
  const fixture = setup();
  fixture.encode.mockRejectedValue(new Error('encoder unavailable'));
  const original = pdf('Credit facility');
  put(fixture.room, 'Credit.pdf', original);
  await fixture.index();
  expect(fixture.docs.records(dealId)[0]?.words).toContain('credit');
  expect(fixture.encode).toHaveBeenCalledTimes(1);
  expect(await fixture.meaning.needs(dealId, idOf(original), 1)).toBe(true);
});

it('bypasses the injected meaning index when disabled by control', async () => {
  enableMeaningSearch(false);
  try {
    const fixture = setup();
    const access = ['needs', 'put', 'cover', 'rank', 'endIngestion', 'close'] as const;
    const calls = access.map((name) => vi.spyOn(fixture.meaning, name));
    put(fixture.room, 'Credit.pdf', pdf('Credit facility'));
    await fixture.index();
    expect(val(await fixture.backend.ai.rankDocuments!(dealId, 'credit')).meaningIndex).toBeNull();
    await fixture.backend.close();
    expect(fixture.docs.records(dealId)[0]?.words).toContain('credit');
    for (const call of calls) expect(call).not.toHaveBeenCalled();
  } finally {
    enableMeaningSearch(true);
  }
});

it('reads direct Office files once and preserves slide, note and comment units', async () => {
  const fixture = setup();
  const read = vi.spyOn(office, 'officeText');
  put(fixture.room, 'Agreement.docx', wordWithComments(120));
  put(fixture.room, 'Presentation.pptx', deckWithNotes(145, 1));
  put(fixture.room, 'Review.pptx', deckWithComments(145));
  await fixture.index();
  expect(read.mock.calls.map(([, name]) => name).sort()).toEqual([
    'Agreement.docx', 'Presentation.pptx', 'Review.pptx',
  ]);
  expect(fixture.windows().filter((window) => window.includes('Presentation')).map((window) => window.trim()))
    .toEqual(Array(290).fill('Presentation'));
  expect(fixture.windows().map((window) => window.trim())).toEqual(expect.arrayContaining([
    'Agreement', 'Reviewmarker120', 'Speakermarker145', 'Deckmarker145',
  ]));
});

it('reads workbook grids once and keeps worksheet windows and comments separate', async () => {
  const sheets = vi.fn(async () => [
    { name: 'Debt', grid: Array.from({ length: 1000 }, () => ['Secured term loan', 'Interest reserve']) },
    { name: 'Cash', grid: [['Cash position', 'Restricted cash\nMinimum balance\nFinal cash covenant']] },
  ]);
  const convert = Object.assign(standInConverter().convert, { sheets });
  const fixture = setup({ convert });
  put(fixture.room, 'Financial model.xlsx', commentWorkbook(100, 120));
  await fixture.index();
  expect(sheets).toHaveBeenCalledTimes(1);
  expect(fixture.windows()).toEqual(expect.arrayContaining([
    'Debt Secured term loan Interest reserve', 'Cash Cash position Restricted cash',
    'Final cash covenant', 'Threadmarker120',
  ]));
  expect(fixture.windows().some((window) => /Interest reserve.*Cash/.test(window))).toBe(false);
});

it('pauses streamed CSV embedding at an acknowledgment and keeps the long cell and final line', async () => {
  const fixture = setup();
  const entered = deferred<void>();
  const release = deferred<void>();
  const encode = fixture.encode.getMockImplementation()!;
  fixture.encode.mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return encode(...args);
  });
  const streams = vi.spyOn(fs, 'createReadStream');
  const longCell = `Unrestricted liquidity ${'working capital '.repeat(140_000)}end of long cell`;
  const rows = 'Lease maturity,Representations,Collateral\n'.repeat(1500);
  const csv = Buffer.from(`\uFEFF${rows}"${longCell}\nLast covenant",Final evidence`, 'utf16le');
  put(fixture.room, 'Debt register.csv', csv);
  const indexing = fixture.index();
  try {
    await Promise.race([entered.promise, indexing]);
    expect(fixture.encode).toHaveBeenCalledTimes(1);
    const parser = streams.mock.results[2]?.value as fs.ReadStream;
    expect(parser.bytesRead).toBeLessThan(csv.length);
  } finally {
    release.resolve();
    await indexing;
  }
  expect(streams).toHaveBeenCalledTimes(3); // room copy and two streamed parses of BOM-marked UTF-16
  expect(fixture.windows().some((window) => window.includes(longCell))).toBe(true);
  expect(fixture.windows()).toContain('Final evidence');
});

it('publishes all words from a 100,000-window CSV while the 384-dimension encoder is held', async () => {
  const fixture = setup();
  const entered = deferred<void>();
  const release = deferred<void>();
  const encode = fixture.encode.getMockImplementation()!;
  fixture.encode.mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return encode(...args);
  });
  const text = 'Lease maturity,Collateral\n'.repeat(100_000) + 'Final cross-default covenant';
  const docId = idOf(text);
  put(fixture.room, 'Credit register.csv', text);
  const indexing = fixture.index();
  try {
    await Promise.race([entered.promise, indexing]);
    expect(fixture.encode).toHaveBeenCalledTimes(1);
    const words = testWordIndex(nodeFolder(path.join(fixture.root, 'shared')));
    expect(words.has(dealId, docId)).toBe(true);
    expect(words.score(dealId, new Set(['covenant']), [{ docId, named: new Set() }]).get(docId)).toBeGreaterThan(0);
    expect(fixture.docs.records(dealId)[0]?.words).toContain('covenant');
    expect(await fixture.meaning.needs(dealId, docId, 1)).toBe(true);
  } finally {
    release.resolve();
    await indexing;
  }
  expect(fixture.windows()).toHaveLength(100_001);
  expect(await fixture.meaning.needs(dealId, docId, 1)).toBe(false);
});

it('commits attached documents once using the successful direct or paged extraction', async () => {
  const fixture = setup({ convert: standInConverter().convert });
  const original = pdf('Executed security agreement', 90);
  const word = wordWithComments(100);
  const paged = vi.spyOn(conversion, 'pdfLook');
  const direct = vi.spyOn(office, 'officeText');
  const commit = vi.spyOn(fixture.meaning, 'put');
  val(await fixture.backend.docs.attach(dealId, { name: 'Security.pdf', bytes: original }));
  val(await fixture.backend.docs.attach(dealId, { name: 'Credit.docx', bytes: word }));
  expect(paged).toHaveBeenCalledTimes(2);
  expect(direct).toHaveBeenCalledTimes(1);
  expect(commit.mock.calls.map(([, id]) => id)).toEqual([idOf(original), idOf(word)]);
  const windows = fixture.windows().map((window) => window.trim());
  expect(windows).toEqual(expect.arrayContaining(['Executed security agreement, page 90', 'Reviewmarker100']));
  expect(windows.some((window) => window.startsWith('converted from'))).toBe(false);
});

it('reads the CSV meaning windows after publishing the attachment', async () => {
  const fixture = setup();
  const bytes = Buffer.from('Covenant,Settlement date\nTerm sheet,December 2026\n');
  val(await fixture.backend.docs.attach(dealId, { name: 'Terms.csv', bytes }));
  expect(fixture.windows().join(' ')).toContain('Covenant');
});

it('does not index the contents of a refused attachment', async () => {
  const service = new StandInService();
  service.capacity = 0;
  const fixture = setup({ service });
  const bytes = pdf('Executed security agreement');
  expect(await fixture.backend.docs.attach(dealId, { name: 'Security.pdf', bytes }))
    .toMatchObject({ ok: false });
  expect(fixture.windows()).toEqual([]);
  expect(testWordIndex(nodeFolder(path.join(fixture.root, 'shared'))).has(dealId, idOf(bytes))).toBe(false);
});

it('keeps attached Office annotations unread on failure even when pages open', async () => {
  const fixture = setup({ convert: standInConverter().convert });
  const bytes = zipOf({
    'word/document.xml': wordPart('<w:p><w:t>Body</w:t></w:p>'),
    'word/comments.xml': '<w:comments><w:comment w:id="1"><w:p><w:t>Unclosed</w:t></w:p>',
  });
  val(await fixture.backend.docs.attach(dealId, { name: 'Credit.docx', bytes }));
  expect(fixture.docs.records(dealId).map(({ pages, words }) => [pages, words])).toEqual([[3, undefined]]);
  expect(await fixture.meaning.needs(dealId, idOf(bytes), 1)).toBe(true);
  expect(fixture.encode).not.toHaveBeenCalled();
});

it('defers a file that grows during the room copy and waits to publish vectors', async () => {
  const fixture = setup();
  await saveDeal(fixture.backend, [fixture.room]);
  const name = 'Credit register.csv';
  const text = 'Credit agreement,Term loan';
  put(fixture.room, name, text);
  const stream = fs.createReadStream.bind(fs);
  vi.spyOn(fs, 'createReadStream').mockImplementationOnce((...args) => {
    fs.appendFileSync(path.join(fixture.room, name), ',Final covenant');
    return stream(...args);
  });
  const cover = vi.spyOn(fixture.meaning, 'cover');
  await fixture.index();
  expect(fixture.docs.records(dealId)).toEqual([]);
  expect(val(await fixture.docs.poll(dealId)).log)
    .toContain(`${name}: still changing, read at the next look`);
  expect(cover).not.toHaveBeenCalled();
  expect(val(await fixture.backend.docs.freshen!(dealId))).toBe('running');
  await fixture.docs.settled(dealId);
  expect(fixture.docs.records(dealId).map((doc) => doc.docId)).toEqual([idOf(text + ',Final covenant')]);
  expect(cover).toHaveBeenCalledWith(dealId, expect.objectContaining({ completeListing: true }), expect.any(Number));
});

it('requires complete listings even when the replacement already has frames for the closed folder', async () => {
  const original = setup({ model: 'medium' });
  const other = path.join(original.root, 'other');
  const facilities = pdf('Senior facilities agreement', 75);
  const shares = pdf('Shareholders agreement', 55);
  put(original.room, 'Facilities.pdf', facilities);
  put(other, 'Shareholders.pdf', shares);
  await saveDeal(original.backend, [original.room, other]);
  val(await original.backend.docs.index(dealId, [folder(original.room), folder(other)]));
  await original.docs.settled(dealId);
  await original.backend.close();

  const replacement = setup({ root: original.root });
  const ids = [idOf(facilities), idOf(shares)];
  await replacement.meaning.put(dealId, ids[1], (async function* () { yield ['Shareholders agreement']; })());
  fs.renameSync(other, `${other}-closed`);
  val(await replacement.backend.docs.freshen!(dealId));
  await replacement.docs.settled(dealId);
  expect((await replacement.meaning.rank(dealId, 'agreement', ids)).status)
    .toMatchObject({ serving: 'medium', indexed: 2 });
  fs.renameSync(`${other}-closed`, other);
  val(await replacement.backend.docs.freshen!(dealId));
  await replacement.docs.settled(dealId);
  expect((await replacement.meaning.rank(dealId, 'agreement', ids)).status?.serving).toBe('small');
});

it('resumes from a synced attachment copy when the first place is missing', async () => {
  const first = setup();
  await saveDeal(first.backend, []);
  const bytes = pdf('Independent auditor report', 92);
  const file = { name: 'Auditor report.pdf', bytes };
  const id = idOf(bytes);
  val(await first.docs.attach(dealId, file));
  const stored = path.join(first.root, 'shared', 'attachments', dealId, first.backend.installId, `${id}.pdf`);
  fs.renameSync(stored, `${stored}.offline`);
  const second = setup({ root: first.root, pc: 'second' });
  val(await second.docs.attach(dealId, file));

  const third = setup({ root: first.root, pc: 'third' });
  expect(val(await third.docs.freshen!(dealId))).toBe('running');
  await third.docs.settled(dealId);
  expect(await third.meaning.needs(dealId, id, 1)).toBe(false);
  expect(third.windows()).toContain('Independent auditor report, page 92');
});

it('keeps the words and retries meaning after a UTF-8 CSV inference failure', async () => {
  const fixture = setup();
  const text = 'Lease maturity,Representations,Collateral\n'.repeat(1500) + 'Final cross-default covenant';
  await saveDeal(fixture.backend, [fixture.room]);
  fixture.encode.mockRejectedValueOnce(new Error('encoder stopped'));
  put(fixture.room, 'Credit register.csv', text);
  await fixture.index();
  expect(fixture.encode).toHaveBeenCalledTimes(1);
  expect(fixture.docs.records(dealId)[0]?.words).toContain('covenant');
  expect(await fixture.meaning.needs(dealId, idOf(text), 1)).toBe(true);
  expect(val(await fixture.backend.docs.freshen!(dealId))).toBe('running');
  await fixture.docs.settled(dealId);
  expect(await fixture.meaning.needs(dealId, idOf(text), 1)).toBe(false);
});

it('keeps CSV words when the second pass cannot read the file', async () => {
  const fixture = setup();
  await saveDeal(fixture.backend, [fixture.room]);
  const csv = Buffer.from('\uFEFFCredit agreement,Final covenant', 'utf16le');
  const docId = idOf(csv);
  put(fixture.room, 'Credit register.csv', csv);
  const stream = fs.createReadStream.bind(fs);
  vi.spyOn(fs, 'createReadStream')
    .mockImplementationOnce(stream) // room copy
    .mockImplementationOnce(stream) // word read
    .mockImplementationOnce((...args) => stream(...args).destroy(new Error('The second read failed.')));
  await fixture.index();
  expect(fixture.docs.records(dealId)[0]?.words).toContain('covenant');
  expect(await fixture.meaning.needs(dealId, docId, 1)).toBe(true);

  expect(val(await fixture.backend.docs.freshen!(dealId))).toBe('running');
  await fixture.docs.settled(dealId);
  expect(await fixture.meaning.needs(dealId, docId, 1)).toBe(false);
});

it('switches models after the existing sheet reader reports a document unreadable', async () => {
  const sheets = vi.fn(async () => [{ name: 'Debt', grid: [['Term loan maturity']] }]);
  const convert = Object.assign(standInConverter().convert, { sheets });
  const original = setup({ model: 'medium', convert });
  await saveDeal(original.backend, [original.room]);
  const workbook = commentWorkbook(1, 1);
  const pdfBytes = pdf('Facilities agreement');
  put(original.room, 'Debt.xlsx', workbook);
  put(original.room, 'Facilities.pdf', pdfBytes);
  await original.index();
  await original.backend.close();

  const replacement = setup({ root: original.root, convert });
  const ids = [idOf(workbook), idOf(pdfBytes)];
  sheets.mockRejectedValueOnce(new Error('Workbook is locked'));
  expect(val(await replacement.backend.docs.freshen!(dealId))).toBe('running');
  await replacement.docs.settled(dealId);
  expect((await replacement.meaning.rank(dealId, 'maturity', ids)).status).toEqual({
    serving: 'small', indexed: 1, total: 2, unembedded: 1,
  });

  expect(val(await replacement.backend.docs.freshen!(dealId))).toBe('running');
  await replacement.docs.settled(dealId);
  expect((await replacement.meaning.rank(dealId, 'maturity', ids)).status?.unembedded).toBe(0);
});

it('leaves unchanged folders alone after the worker reports missing model files', async () => {
  const fixture = setup();
  await saveDeal(fixture.backend, [fixture.room]);
  put(fixture.room, 'Facilities.pdf', pdf('Facilities agreement'));
  fixture.encode.mockRejectedValue(Object.assign(new Error('Missing weights'), { code: 'missingModel' }));
  await fixture.index();
  const extract = vi.spyOn(conversion, 'pdfLook');
  expect(val(await fixture.backend.docs.freshen!(dealId))).toBe('same');
  expect(extract).not.toHaveBeenCalled();
});

it('switches models when the room file is listed but its bytes are locked', async () => {
  const original = setup({ model: 'medium' });
  await saveDeal(original.backend, [original.room]);
  const locked = pdf('Facilities agreement');
  const other = pdf('Closing memorandum');
  put(original.room, 'Facilities.pdf', locked);
  put(original.room, 'Closing.pdf', other);
  await original.index();
  await original.backend.close();

  const replacement = setup({ root: original.root });
  const stream = fs.createReadStream.bind(fs);
  const lockedPath = path.join(original.room, 'Facilities.pdf');
  const read = vi.spyOn(fs, 'createReadStream').mockImplementation((file, options) => {
    if (file !== lockedPath) return stream(file, options);
    const blocked = stream(file, options);
    blocked.destroy(Object.assign(new Error('File is locked'), { code: 'EBUSY' }));
    return blocked;
  });
  const ids = [idOf(locked), idOf(other)];
  expect(val(await replacement.backend.docs.freshen!(dealId))).toBe('running');
  await replacement.docs.settled(dealId);
  expect((await replacement.meaning.rank(dealId, 'maturity', ids)).status).toEqual({
    serving: 'small', indexed: 1, total: 2, unembedded: 1,
  });

  read.mockRestore();
  expect(val(await replacement.backend.docs.freshen!(dealId))).toBe('running');
  await replacement.docs.settled(dealId);
  expect((await replacement.meaning.rank(dealId, 'maturity', ids)).status?.unembedded).toBe(0);
});

it('switches models when a synced attachment exists but its bytes are locked', async () => {
  const original = setup({ model: 'medium' });
  await saveDeal(original.backend, []);
  const locked = pdf('Facilities agreement');
  const other = pdf('Closing memorandum');
  const ids = [idOf(locked), idOf(other)];
  val(await original.backend.docs.attach(dealId, { name: 'Facilities.pdf', bytes: locked }));
  val(await original.backend.docs.attach(dealId, { name: 'Closing.pdf', bytes: other }));
  await original.backend.docs.freshen!(dealId);
  await original.backend.close();

  const replacement = setup({ root: original.root });
  const installedBy = path.join(original.root, 'shared', 'attachments', dealId, original.backend.installId);
  const lockedPath = path.join(installedBy, `${ids[0]}.pdf`);
  fs.utimesSync(lockedPath, new Date(0), new Date(0));
  const open = fs.openSync.bind(fs);
  const read = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    if (file === lockedPath) throw Object.assign(new Error('File is locked'), { code: 'EBUSY' });
    return open(file, flags, mode);
  });

  expect(val(await replacement.backend.docs.freshen!(dealId))).toBe('running');
  await replacement.docs.settled(dealId);
  expect((await replacement.meaning.rank(dealId, 'maturity', ids)).status).toEqual({
    serving: 'small', indexed: 1, total: 2, unembedded: 1,
  });

  read.mockRestore();
  expect(val(await replacement.backend.docs.freshen!(dealId))).toBe('running');
  await replacement.docs.settled(dealId);
  expect((await replacement.meaning.rank(dealId, 'maturity', ids)).status?.unembedded).toBe(0);
});

it('keeps replacement pending when an unlocked copy extracts but its embedding fails', async () => {
  const original = setup({ model: 'medium' });
  await saveDeal(original.backend, [original.room]);
  const duplicated = 'Term loan facility matures in five years';
  const covenants = 'Monthly covenants include liquidity';
  put(original.room, 'A/Facility.csv', duplicated);
  put(original.room, 'B/Facility.csv', duplicated);
  put(original.room, 'Covenants.csv', covenants);
  await original.index();
  await original.backend.close();

  const replacement = setup({ root: original.root });
  const encode = replacement.encode.getMockImplementation()!;
  replacement.encode.mockImplementation(async (model, kind, texts) => {
    if (kind === 'passage' && texts.includes(duplicated)) throw new Error('Inference failed');
    return encode(model, kind, texts);
  });
  const open = fs.createReadStream.bind(fs);
  const lockedPath = path.join(original.room, 'A', 'Facility.csv');
  const read = vi.spyOn(fs, 'createReadStream').mockImplementation((file, options) => {
    const stream = open(file, options);
    if (file === lockedPath) stream.destroy(Object.assign(new Error('File is locked'), { code: 'EBUSY' }));
    return stream;
  });
  try {
    expect(val(await replacement.backend.docs.freshen!(dealId))).toBe('running');
    await replacement.docs.settled(dealId);
    const ids = [idOf(duplicated), idOf(covenants)];
    expect((await replacement.meaning.rank(dealId, 'maturity', ids)).status).toEqual({
      serving: 'medium', indexed: 1, total: 2, unembedded: 0,
    });
  } finally {
    read.mockRestore();
  }
});
