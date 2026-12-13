import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { sha256 } from '../../src/domain/sha256';
import { idOf, keepLines, pc, pdf, put, tmp, val } from './docsKit';

vi.setConfig(processDeadlines('testTimeout'));

it('returns usable local PDF paths after reading more than 500 cited documents', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  const files = Array.from({ length: 501 }, (_, index) => ({
    name: `Facility agreement for portfolio company ${index + 1}.pdf`,
    bytes: pdf(`Facility agreement for portfolio company ${index + 1}`),
  }));
  for (const file of files) put(vdr, file.name, file.bytes);
  keepLines(root, files.map(({ name, bytes }) => ({
    v: 1, pc: 'office', at: '2026-11-01T00:00:00.000Z', docId: idOf(bytes), hash: sha256(bytes),
    name, folder: vdr, rel: name, size: bytes.length, pages: 1, words: ['facility', 'agreement'],
  })));
  const { docs } = pc(root, 'office');
  const paths: string[] = [];
  for (const file of files) {
    const page = val(await docs.page('d1', { doc: file.name, docId: idOf(file.bytes) }, 'p. 1'));
    if (page.kind !== 'pdf' || !page.url) throw new Error('Expected a PDF page');
    paths.push(fileURLToPath(page.url));
  }
  expect(new Set(paths).size).toBe(files.length);
  expect(paths[0]).toBe(path.join(vdr, files[0].name));
}, processTimeout);
