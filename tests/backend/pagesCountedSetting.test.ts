// @vitest-environment node
// Editing the control file's `limits.pagesCounted` changes how many of a document's best pages its rank adds up.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { countPages } from '../../src/backend/wordIndex';
import { testWordIndex } from './wordIndexKit';
import { indexWords } from '../../src/backend/words';

const setting = vi.hoisted(() => ({ pagesCounted: 2 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get pagesCounted() { return setting.pagesCounted; } };
  return { ...actual, control: { ...actual.control, limits } };
});

const clause = 'the zorp quix clause';
const filler = 'unrelated words about something else entirely';
/** Two 360-page agreements, with 24 copies of the clause in one and a single copy in the other. */
function scoreBoth(): { repeated: number; one: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pages-counted-'));
  try {
    const index = testWordIndex(nodeFolder(dir));
    const pages = Array.from({ length: 360 }, (_, index) => index % 15 === 14 ? clause : filler);
    const control = Array.from({ length: 360 }, (_, index) => index === 359 ? clause : filler);
    index.add('d', 'repeated', countPages(pages));
    index.add('d', 'one', countPages(control));
    index.add('d', 'none', countPages([filler, filler, filler]));
    const docs = ['repeated', 'one'].map((docId) => ({ docId, named: new Set<string>() }));
    const scores = index.score('d', new Set(indexWords('zorp quix')), docs);
    return { repeated: scores.get('repeated')!, one: scores.get('one')! };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

it.each([[1, 1], [5, 5], [12, 12], [30, 24]])('adds up %i best pages of a 360-page document', (limit, scored) => {
  setting.pagesCounted = limit;
  const { repeated, one } = scoreBoth();
  expect(one).toBeGreaterThan(0);
  expect(repeated).toBeCloseTo(scored * one, 12);
});
