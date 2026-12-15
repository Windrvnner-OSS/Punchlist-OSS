// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { countPages, countWords, bm25 } from '../../src/backend/wordIndex';
import { testWordIndex } from './wordIndexKit';
import { indexWords } from '../../src/backend/words';
import { processTimeout } from '../host/hostLifecycleHarness';
import { buildRoom } from './pageRankingRoom';

const roots: string[] = [];
afterAll(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

/** 1 + how many other documents score at least as high: a tie counts against the target */
const rankOf = (scores: Map<string, number>, target: string): number => {
  const mine = scores.get(target) ?? 0;
  return 1 + [...scores].filter(([id, s]) => id !== target && s >= mine).length;
};

describe('a clause on one page of a long agreement, in a room of 1,000 documents', () => {
  const room = buildRoom(7);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pages-'));
  roots.push(dir);
  const index = testWordIndex(nodeFolder(dir));
  const named = room.docs.map((d) => ({ docId: d.id, named: new Set(indexWords(d.name)) }));
  for (const d of room.docs) index.add('deal', d.id, countPages(d.pages));

  /** today's ranking, for comparison: the whole document as one text, its length held against it (BM25's b 0.75) */
  const counted = room.docs.map((d) => countWords(d.pages.join('\n')));
  const wholeDocument = (text: string): Map<string, number> => {
    const asked = new Set(indexWords(text));
    const entries = room.docs.map((d, i) => ({
      id: d.id, named: new Set(indexWords(d.name)), title: new Set(counted[i].title),
      tf: (w: string) => counted[i].counts.get(w) ?? 0, length: counted[i].length,
    }));
    return bm25(asked, entries, {
      size: room.docs.length, avgLength: counted.reduce((s, c) => s + c.length, 0) / counted.length,
      docsWith: (w) => counted.filter((c) => c.counts.has(w)).length,
    });
  };

  it('has the scale of a deal: 1,000 documents and over 12,000 pages', () => {
    expect(room.docs.length).toBe(1000);
    expect(room.docs.reduce((n, d) => n + d.pages.length, 0)).toBeGreaterThan(12000);
    expect(room.queries.length).toBe(90);
  });

  it('puts the agreement in the first eight for nearly every search of two or four words, and for many of one', () => {
    const recall = (kind: string) => {
      const queries = room.queries.filter((q) => q.kind === kind);
      const found = queries.filter((q) => {
        return rankOf(index.score('deal', new Set(indexWords(q.text)), named), q.target) <= 8;
      });
      return found.length / queries.length;
    };
    expect(recall('single')).toBeGreaterThanOrEqual(0.4);
    expect(recall('two')).toBeGreaterThanOrEqual(0.9);
    expect(recall('four')).toBeGreaterThanOrEqual(0.9);
  }, processTimeout);

  it('is not what ranking the whole document does with its length held against it', () => {
    const sample = room.queries.filter((_, i) => i % 3 === 1);
    const found = sample.filter((q) => rankOf(wholeDocument(q.text), q.target) <= 8);
    expect(found.length / sample.length).toBeLessThan(0.1);
  }, processTimeout);
});

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
