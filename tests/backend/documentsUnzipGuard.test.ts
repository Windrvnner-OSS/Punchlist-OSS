import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { wordPart } from './fixtures/officeParts';
import { deflatedZip } from './zipFixture';
import { tmp, put, pc, folder, val } from './docsKit';

vi.setConfig(processDeadlines('testTimeout'));

const limit = vi.hoisted(() => ({ unzippedMB: 100 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get unzippedMB() { return limit.unzippedMB; } };
  return { ...actual, control: { ...actual.control, limits } };
});

const indexAll = async (office: ReturnType<typeof pc>, vdr: string) => {
  val(await office.docs.index('d1', [folder(vdr)]));
  await office.docs.settled('d1');
  return val(await office.docs.poll('d1'));
};

describe('a Word file past limits.unzippedMB', () => {
  it('is named unread, kept from the converter, and read once it fits', async () => {
    const root = tmp();
    const vdr = path.join(root, 'vdr');
    const body = '<w:p><w:r><w:t>margin ratio</w:t></w:r></w:p>'.repeat(40_000);
    const big = deflatedZip({ 'word/document.xml': Buffer.from(wordPart(`<w:body>${body}</w:body>`)) });
    put(vdr, 'Huge.docx', big);
    const office = pc(root, 'office', undefined, { index: true });
    limit.unzippedMB = 1;
    try {
      const first = await indexAll(office, vdr);
      expect(first.log.join(' ')).toContain('could not be read');
      expect(office.converted).toEqual([]);   // left unread, not handed to the converter instead
      const record = office.docs.records('d1').find((found) => found.name === 'Huge.docx');
      expect(record?.words).toBeUndefined();   // not saved as no text
      // named again on every run
      expect((await indexAll(office, vdr)).log.join(' ')).toContain('could not be read');
    } finally {
      limit.unzippedMB = 100;
    }
    await indexAll(office, vdr);
    expect(office.docs.records('d1').find((found) => found.name === 'Huge.docx')?.words).toEqual(['margin', 'ratio']);
  });
});
