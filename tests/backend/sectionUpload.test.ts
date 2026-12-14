// @vitest-environment node
import { PDFDocument } from 'pdf-lib';
import { expect, it } from 'vitest';
import { modelSourceLoading } from '../../src/backend/modelSourceLoading';
import type { WantedDoc } from '../../src/backend/storeKeeper';

/** a PDF whose page n is n + 100 points wide, so the pages a section holds can be read back */
async function numberedPdf(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let n = 1; n <= pages; n++) doc.addPage([n + 100, 200]);
  return doc.save();
}

it('#49 a section is stored as its own file, cut from the verified bytes of the report', async () => {
  const whole = await numberedPdf(450);
  const source: WantedDoc = { docId: 'doc_a', name: 'Report.pdf', read: async () => whole };
  const stored: WantedDoc[] = [];
  const keeper = { ensure: async (docs: WantedDoc[]) => {
    stored.push(...docs);
    return Object.fromEntries(docs.map((doc) => [doc.docId, `file:${doc.docId}`]));
  } };
  const { load } = modelSourceLoading({
    docs: { wanted: async () => [source] }, keeper: keeper as never,
  }, () => undefined);
  await load('d1', [{ docId: 'doc_a', section: { from: 191, to: 390 } }], 'model');
  expect(stored).toHaveLength(1);
  const cut = await PDFDocument.load(await stored[0].read());
  expect(cut.getPageCount()).toBe(200);
  expect(cut.getPage(0).getWidth()).toBe(291);
  // the report itself is stored whole when it is asked for whole
  stored.length = 0;
  await load('d1', [{ docId: 'doc_a' }], 'model');
  expect(stored.map((doc) => doc.variant)).toEqual([undefined]);
});

it('#49 a section is stored under a name the store keeper recognizes', async () => {
  const whole = await numberedPdf(450);
  const source: WantedDoc = { docId: 'doc_a', name: 'Report.pdf', read: async () => whole };
  const stored: WantedDoc[] = [];
  const keeper = { ensure: async (docs: WantedDoc[]) => {
    stored.push(...docs);
    return Object.fromEntries(docs.map((doc) => [doc.docId, `file:${doc.docId}`]));
  } };
  const docs = { wanted: async () => [source] };
  const { load } = modelSourceLoading({ docs, keeper: keeper as never }, () => undefined);
  await load('d1', [{ docId: 'doc_a', section: { from: 191, to: 390 } }], 'model');
  expect(stored[0].variant).toMatch(/^[0-9a-f]{64}$/);
});
