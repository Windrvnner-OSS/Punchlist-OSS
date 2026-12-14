// @vitest-environment node
import { expect, it } from 'vitest';
import { idOf, NOTES, pc, tmp } from './docsKit';

it('prepares a Word issues list as a PDF without recording an attachment', async () => {
  const { docs } = pc(tmp(), 'preview');
  const docId = idOf(NOTES);
  const source = docs.wantedPreview({ docId, doc: 'Issues.docx' }, NOTES);
  expect(source.name).toBe('Issues.docx.pdf');
  const pdf = await source.read();
  expect(new TextDecoder().decode(pdf.subarray(0, 8))).toBe('%PDF-1.4');
  expect(docs.records('deal')).toEqual([]);
});

it('sends a PDF issues list as it is, whole', async () => {
  const { docs } = pc(tmp(), 'preview');
  const pdf = new TextEncoder().encode('%PDF-1.4 issues list');
  const source = docs.wantedPreview({ docId: idOf(pdf), doc: 'Issues.pdf' }, pdf);
  expect(source.name).toBe('Issues.pdf');
  expect(await source.read()).toEqual(pdf);
});

it('reads the person\'s file again, not held bytes, when a way to is given, and only while it is the same file (#411)', async () => {
  const { docs } = pc(tmp(), 'preview');
  const pdf = new TextEncoder().encode('%PDF-1.4 issues list');
  let onDisk = pdf;
  const source = docs.wantedPreview({ docId: idOf(pdf), doc: 'Issues.pdf' }, pdf, async () => onDisk);
  expect(await source.read()).toEqual(pdf);
  onDisk = new TextEncoder().encode('%PDF-1.4 a different list');
  await expect(source.read()).rejects.toThrow(/left this PC's copy/);
});
