// @vitest-environment node
import path from 'node:path';
import { expect, it } from 'vitest';
import { hashBytes } from '../../src/backend/documents';
import { idOf, keepLines, pc, pdf, put, tmp, val } from './docsKit';

it('keeps the earliest document token after opening more than 500 documents', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  const files = Array.from({ length: 501 }, (_, index) => ({
    name: `Facility agreement for portfolio company ${index + 1}.pdf`,
    bytes: pdf(`Facility agreement for portfolio company ${index + 1}`),
  }));
  for (const file of files) put(vdr, file.name, file.bytes);
  keepLines(root, files.map(({ name, bytes }) => ({
    v: 1, pc: 'office', at: '2026-11-01T00:00:00.000Z', docId: idOf(bytes), hash: hashBytes(bytes),
    name, folder: vdr, rel: name, size: bytes.length, pages: 1, words: ['facility', 'agreement'],
  })));
  const { docs } = pc(root, 'office');
  const tokens: string[] = [];
  for (const file of files) {
    const page = val(await docs.page('d1', { doc: file.name, docId: idOf(file.bytes) }, 'p. 1'));
    if (page.kind !== 'pdf' || !page.url) throw new Error('Expected a PDF page');
    tokens.push(page.url.slice('punchlist-doc://'.length));
  }
  expect(new Set(tokens).size).toBe(files.length);
  expect(docs.fileFor(tokens[0])).toBe(path.join(vdr, files[0].name));
});
