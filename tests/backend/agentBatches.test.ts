// @vitest-environment node
/** Cutting a folder read's batch in halves after the service refuses it as too long (#451). */
import { describe, it, expect } from 'vitest';
import { batchesOf, splitBatch } from '../../src/backend/agentBatches';
import type { DealDoc } from '../../src/backend/agentKit';
import type { DocRecord } from '../../src/backend/documents';

const rec = (name: string) => ({ docId: `doc_${name}`, name }) as unknown as DocRecord;
const dealDoc = (name: string): DealDoc => ({ dealId: 'd1', rec: rec(name) });
const names = (docs: DealDoc[]) => docs.map((d) => d.rec.name);

describe('splitBatch (#451)', () => {
  const todo = Array.from({ length: 8 }, (_v, i) => dealDoc(`P${i + 1}`));

  it('halves a batch by document, each half with its own places in the folder', () => {
    const [batch] = batchesOf(todo, undefined, 8);
    const halves = splitBatch(batch);
    expect(halves.map((h) => [h.first, h.last, names(h.recs)])).toEqual([
      [1, 4, ['P1', 'P2', 'P3', 'P4']],
      [5, 8, ['P5', 'P6', 'P7', 'P8']],
    ]);
  });

  it('keeps a blackline with its clean draft, and the clean draft outside the list too', () => {
    const clean = rec('P5 clean');
    const cleans = new Map<string, DocRecord>([[todo[4].rec.docId, clean]]);
    const [batch] = batchesOf(todo, () => cleans, 9);
    const halves = splitBatch(batch);
    const second = halves[1];
    expect(names(second.recs)).toContain('P5');
    expect(names(second.recs)).toContain('P5 clean');
    // every record of the batch is in some half
    expect(new Set(halves.flatMap((h) => names(h.recs)))).toEqual(new Set(names(batch.recs)));
  });

  it('holds a clean draft once in a half when two blacklines share it', () => {
    const clean = rec('P5 clean');
    const cleans = new Map<string, DocRecord>([[todo[4].rec.docId, clean], [todo[5].rec.docId, clean]]);
    const [batch] = batchesOf(todo, () => cleans, 9);
    const second = splitBatch(batch)[1];
    expect(names(second.recs).filter((name) => name === 'P5 clean').length).toBe(1);
    expect(names(second.recs)).toEqual(expect.arrayContaining(['P5', 'P6', 'P5 clean']));
  });

  it('has nothing to split when the batch holds one document', () => {
    const [batch] = batchesOf([todo[0]], undefined, 8);
    expect(splitBatch(batch)).toEqual([]);
  });

  it('splits 8 into 4 and 4, then 2 and 2, then 1 and 1, each half smaller than its parent', () => {
    let level = batchesOf(todo, undefined, 8);
    for (const size of [8, 4, 2]) {
      level = level.flatMap((batch) => splitBatch(batch));
      expect(level.every((b) => b.recs.length === size / 2)).toBe(true);
    }
  });
});
