// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { control } from '../../src/control';
import { libreOfficeConverter, pdfLook, type Converter } from '../../src/backend/convert';
import { sha256 } from '../../src/domain/sha256';
import { resultValue } from '../../src/domain/result';
import { folder, idOf, keepLines, pc, pdf, put, standInConverter, tmp } from './docsKit';
import { hasImpress, hasOffice, soffice } from './officePrerequisites';
import { processTimeout } from '../deadlines';

function source(root: string, name: string, bytes: Uint8Array) {
  const folder = path.join(root, 'vdr');
  put(folder, name, bytes);
  return {
    v: 1, pc: 'office', at: '2026-12-04T00:00:00.000Z', folder, name, rel: name,
    docId: idOf(bytes), hash: sha256(bytes), size: bytes.length,
  };
}

it('returns the original PDF and validates the cited page', async () => {
  const root = tmp();
  const bytes = pdf('Original', 2);
  const original = source(root, 'Original.pdf', bytes);
  const sheet = source(root, 'Sheet.csv', Buffer.from('Cell'));
  keepLines(root, [{ ...original, pages: 99 }, sheet]);
  const { docs } = pc(root, 'office');
  const ref = { doc: original.name, docId: original.docId };
  const file = resultValue(await docs.readDocumentFile('d1', ref));
  expect(file).toEqual({ path: path.join(original.folder, original.name), pages: 2, page: 1 });
  expect(fs.readFileSync(file.path)).toEqual(Buffer.from(bytes));
  expect(resultValue(await docs.readDocumentFile('d1', ref, 2))).toEqual({ ...file, page: 2 });
  for (const page of [0, 1.5, 3]) {
    expect(await docs.readDocumentFile('d1', ref, page)).toMatchObject({ error: { kind: 'invalid' } });
  }
  expect(await docs.readDocumentFile('d1', { ...ref, docId: 'missing' }))
    .toMatchObject({ error: { kind: 'notFound' } });
  expect(await docs.readDocumentFile('d1', { doc: sheet.name, docId: sheet.docId }))
    .toMatchObject({ error: { kind: 'invalid' } });
}, processTimeout);

it('refuses an indexed PDF replaced with different bytes of the same size and mtime', async () => {
  const root = tmp();
  const bytes = pdf('Original');
  const original = source(root, 'Original.pdf', bytes);
  const file = path.join(original.folder, original.name);
  const time = new Date('2026-12-04T00:00:00.000Z');
  fs.utimesSync(file, time, time);
  const { docs } = pc(root, 'office');
  resultValue(await docs.index('d1', [folder(original.folder)]));
  await docs.settled('d1');
  const ref = { doc: original.name, docId: original.docId };
  expect(resultValue(await docs.readDocumentFile('d1', ref)).path).toBe(file);

  const replacement = pdf('Replaced');
  expect(replacement.length).toBe(bytes.length);
  expect(sha256(replacement)).not.toBe(original.hash);
  fs.writeFileSync(file, replacement);
  fs.utimesSync(file, time, time);
  expect(await docs.readDocumentFile('d1', ref)).toEqual({
    ok: false, error: { kind: 'notFound', message: 'Original.pdf could not be found in the deal’s folders' },
  });
}, processTimeout);

it('locates a moved original without updating shared document records', async () => {
  const root = tmp();
  const original = source(root, 'Original.pdf', pdf('Moved'));
  keepLines(root, [original]);
  const { docs, shared } = pc(root, 'office');
  const log = 'docs-office-d1.jsonl';
  const before = shared.read(log);
  const moved = path.join(original.folder, 'Moved.pdf');
  fs.renameSync(path.join(original.folder, original.name), moved);
  const result = resultValue(await docs.readDocumentFile('d1', { doc: original.name, docId: original.docId }));
  expect(result.path).toBe(moved);
  expect(shared.read(log)).toBe(before);
}, processTimeout);

it('refuses a document indexed with a different converter', async () => {
  const root = tmp();
  const original = source(root, 'Source.docx', Buffer.from('Source'));
  keepLines(root, [{ ...original, via: 'different' }]);
  const { docs, converted } = pc(root, 'office');
  expect(await docs.readDocumentFile('d1', { doc: original.name, docId: original.docId })).toMatchObject({
    error: { kind: 'notFound', message: expect.stringContaining('indexed with a different converter') },
  });
  expect(converted).toEqual([]);
}, processTimeout);

it('retries a conversion that produced a corrupt PDF', async () => {
  const root = tmp();
  const original = source(root, 'Source.docx', Buffer.from('Source'));
  keepLines(root, [original]);
  const standIn = standInConverter().convert;
  let first = true;
  const convert: Converter = Object.assign(async (...args: Parameters<Converter>) => {
    const converted = await standIn(...args);
    if (first) fs.writeFileSync(converted, 'broken');
    first = false;
    return converted;
  }, { id: standIn.id });
  const { docs } = pc(root, 'office', undefined, { convert });
  const ref = { doc: original.name, docId: original.docId };
  expect(await docs.readDocumentFile('d1', ref)).toMatchObject({ ok: false });
  expect(resultValue(await docs.readDocumentFile('d1', ref)).pages).toBe(3);
}, processTimeout);

it('converts the verified bytes, not a later save of the source file', async () => {
  const root = tmp();
  const original = source(root, 'Source.docx', Buffer.from('Source'));
  keepLines(root, [original]);
  const standIn = standInConverter().convert;
  const converted: string[] = [];
  const convert: Converter = Object.assign(async (...args: Parameters<Converter>) => {
    // The source is saved again after its bytes were verified and before the converter reads them.
    fs.writeFileSync(path.join(original.folder, original.name), 'Replaced');
    converted.push(fs.readFileSync(args[0], 'utf8'));
    return standIn(...args);
  }, { id: standIn.id });
  const { docs } = pc(root, 'office', undefined, { convert });
  resultValue(await docs.readDocumentFile('d1', { doc: original.name, docId: original.docId }));
  expect(converted).toEqual(['Source']);
}, processTimeout);

async function expectStyledPage(file: string, placement: 'word-margin' | 'slide-center') {
  const { getDocument, OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const document = await getDocument({ data: new Uint8Array(fs.readFileSync(file)), verbosity: 0 }).promise;
  try {
    const page = await document.getPage(1);
    const content = await page.getTextContent();
    const text = content.items.filter((item) => 'str' in item);
    const heading = text.find((item) => item.str.includes('Styled heading'));
    const left = text.find((item) => item.str.includes('Table left'));
    const right = text.find((item) => item.str.includes('Table right'));
    if (!heading) throw new Error('Styled heading was not converted');
    expectHeadingPlacement(heading.transform[4], text, placement);
    expect(left?.transform[5]).toBeLessThan(heading?.transform[5] ?? 0);
    expect(right?.transform[4]).toBeGreaterThan(left?.transform[4] ?? Infinity);

    // PDF.js exposes the embedded font and the fill color in effect when each run is drawn.
    const operators = await page.getOperatorList();
    const face = page.commonObjs.get(heading.fontName);
    expect(face.name).toMatch(/bold/i);
    let red = false;
    let redText = '';
    operators.fnArray.forEach((operation, index) => {
      const args = operators.argsArray[index];
      if (operation === OPS.setFillRGBColor) red = args[0] === 255 && args[1] === 0 && args[2] === 0;
      if (operation === OPS.showText && red) {
        redText += args[0].map((glyph: { unicode: string } | number) =>
          typeof glyph === 'number' ? '' : glyph.unicode).join('');
      }
    });
    expect(redText).toContain('Red text');
    expect(operators.fnArray).toContain(OPS.constructPath);
  } finally {
    await document.destroy();
  }
}

function expectHeadingPlacement(
  headingX: number,
  text: { str: string; transform: number[]; width: number }[],
  placement: 'word-margin' | 'slide-center',
) {
  if (placement === 'word-margin') {
    // StyledSource.docx declares a 1440-twip left margin.
    expect(Math.abs(headingX - 1440 / 20), 'Word heading at left margin').toBeLessThan(1);
    return;
  }

  // The slide's text box starts at 914,400 EMU and is 6,400,800 EMU wide; the line stays inside it, whichever font
  // and alignment the converter's machine gives it.
  const boxLeft = 914_400 / 12_700;
  const boxRight = (914_400 + 6_400_800) / 12_700;
  const suffix = text.find((item) => item.str.includes('Red text'));
  if (!suffix) throw new Error('Slide heading suffix was not converted');
  expect(headingX, 'Slide heading starts inside its text box').toBeGreaterThanOrEqual(boxLeft - 1);
  const lineEnd = suffix.transform[4] + suffix.width;
  expect(lineEnd, 'Slide heading ends inside its text box').toBeLessThanOrEqual(boxRight + 1);
}

const fixtureBytes = (name: string) => fs.readFileSync(path.join(__dirname, 'fixtures', name));

async function exerciseRetainedFiles(root: string, convert: Converter, sources: ReturnType<typeof source>[]) {
  const fillers = Array.from({ length: control.limits.openPdfsKept }, (_, index) =>
    source(root, `Eviction ${index}.docx`, Buffer.from(`Eviction ${index}`)));
  keepLines(root, [...sources, ...fillers]);
  const standIn = standInConverter(convert.id).convert;
  const withFillers: Converter = Object.assign(
    (...args: Parameters<Converter>) => (args[4]?.startsWith('Eviction ') ? standIn : convert)(...args),
    { id: convert.id },
  );
  const { docs, shared } = pc(root, 'office', undefined, { convert: withFillers });
  const log = 'docs-office-d1.jsonl';
  const before = shared.read(log);
  const views = await Promise.all(sources.map(async ({ name, docId }) => {
    const ref = { doc: name, docId };
    const [first, second] = await Promise.all([docs.readDocumentFile('d1', ref), docs.readDocumentFile('d1', ref)]);
    expect(first).toEqual(second);
    return resultValue(first);
  }));
  expect(shared.read(log)).toBe(before);
  const originalBytes = views.map((view) => fs.readFileSync(view.path));

  const pageFiles = [];
  for (const { name, docId } of sources) {
    const [wanted] = await docs.wanted('d1', [docId]);
    await wanted.read();
    const page = resultValue(await docs.page('d1', { doc: name, docId }, 'p. 1'));
    if (page.kind !== 'pdf' || !page.url) throw new Error('Expected a viewer PDF URL');
    const pageFile = fileURLToPath(page.url);
    expect(pageFile && fs.existsSync(pageFile)).toBe(true);
    pageFiles.push(pageFile);
  }
  for (const { name, docId } of fillers) resultValue(await docs.page('d1', { doc: name, docId }, 'p. 1'));
  for (const pageFile of pageFiles) expect(pageFile && fs.existsSync(pageFile)).toBe(false);
  for (const [index, view] of views.entries()) expect(fs.readFileSync(view.path)).toEqual(originalBytes[index]);
  return views;
}

it('keeps converted reads through analysis discard and viewer eviction until startup', async () => {
  const root = tmp();
  const { convert } = standInConverter();
  const [view] = await exerciseRetainedFiles(root, convert, [source(root, 'Source.docx', fixtureBytes('Notes.docx'))]);
  pc(root, 'office', undefined, { convert });
  expect(fs.existsSync(view.path)).toBe(false);
}, processTimeout);

it.skipIf(!hasOffice || !hasImpress())('returns styled converted pages that survive viewer eviction', async () => {
  const root = tmp();
  const convert = libreOfficeConverter({ soffice, profile: path.join(root, 'profile') });
  const sources = ['StyledSource.docx', 'StyledSource.pptx', 'Tracked.docx'].map((name) =>
    source(root, name, fixtureBytes(name)));
  const views = await exerciseRetainedFiles(root, convert, sources);
  await expectStyledPage(views[0].path, 'word-margin');
  await expectStyledPage(views[1].path, 'slide-center');
  const markup = (await pdfLook(fs.readFileSync(views[2].path))).texts?.join(' ');
  expect(markup).toContain('DELETEDROW');
  expect(markup).toContain('INSERTEDROW');
  expect(markup).not.toContain('COMMENTTEXT');

  pc(root, 'office', undefined, { convert });
  for (const view of views) expect(fs.existsSync(view.path)).toBe(false);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
