// @vitest-environment node
// Editing the control file's `limits.pagesCounted` changes how many of a document's best pages its rank adds up.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { countPages, wordIndex } from '../../src/backend/wordIndex';
import { indexWords } from '../../src/backend/words';

const setting = vi.hoisted(() => ({ pagesCounted: 2 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get pagesCounted() { return setting.pagesCounted; } };
  return { ...actual, control: { ...actual.control, limits } };
});

const clause = 'the zorp quix clause';
const filler = 'unrelated words about something else entirely';
/** a document with the same clause on four pages, and one with it on a single page, in a room with background pages */
function scoreBoth(): { four: number; one: number } {
  const ix = wordIndex(nodeFolder(fs.mkdtempSync(path.join(os.tmpdir(), 'pages-counted-'))));
  ix.add('d', 'four', countPages([filler, clause, clause, clause, clause]));
  ix.add('d', 'one', countPages([filler, clause, filler, filler, filler]));
  ix.add('d', 'none', countPages([filler, filler, filler]));
  const docs = ['four', 'one'].map((id) => ({ docId: id, named: new Set<string>() }));
  const s = ix.score('d', new Set(indexWords('zorp quix')), docs);
  return { four: s.get('four')!, one: s.get('one')! };
}

it.each([1, 2, 3, 4])('adds up %i best pages of a document', (pages) => {
  setting.pagesCounted = pages;
  const { four, one } = scoreBoth();
  expect(four / one).toBeCloseTo(pages, 5);
});
