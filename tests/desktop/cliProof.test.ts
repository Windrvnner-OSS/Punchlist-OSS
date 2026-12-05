// @vitest-environment node
// The proof (#1739): the built program, run as separate processes in a fresh profile with a scripted model, does the
// whole pipeline. Nothing is seeded in process; every record is made by a command.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  root = mkdtempSync(path.join(mkdirSync('out', { recursive: true }) ?? path.resolve('out'), 'cli-proof-run-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

let pc: Pc;

test('a new team signs in and reads a data room through the program', async () => {
  const unhandled = path.join(root, 'unhandled.jsonl');
  pc = profile(program.file, path.join(root, 'pc-a'), { PUNCHLIST_PROOF_UNHANDLED: unhandled });
  const status = await startTeam(pc, root, writeDataRoom(root));
  expect(status.indexing).toMatchObject({ files: 3, indexed: 3, stalled: false });

  // the very next command after a sign-in is not refused as read-only
  const chat = done(await pc.json('ask', '--message', 'What is the lock-up?', '--deal', '1'));
  expect(chat).toMatchObject({ state: 'done', text: expect.stringContaining('1.25x') });
  expect(chat.sources[0]).toMatchObject({ doc: 'Credit Agreement.pdf', loc: 'p. 1' });

  // documents: the list, each page of a PDF, and the file itself
  const docs = done(await pc.json('docs', '--deal', '1')).items;
  expect(docs.map((d: { doc: string; pages: number }) => [d.doc, d.pages]).sort()).toEqual(
    [['Credit Agreement.pdf', 3], ['Lunch menu.pdf', 1], ['Term sheet (signed).pdf', 2]]);
  const credit = docs.find((d: { doc: string }) => d.doc === 'Credit Agreement.pdf');
  for (let page = 1; page <= credit.pages; page++) {
    const read = done(await pc.json('read', 'files', '--doc', credit.doc, '--doc-id', credit.docId, '--page', String(page), '--deal', '1'));
    expect(read).toMatchObject({ pages: 3, page });
    expect(readFileSync(read.path).toString('latin1')).toContain('credit agreement lock-up 1.25x');
    const cited = done(await pc.json('read', 'pages', '--doc', credit.doc, '--doc-id', credit.docId, '--loc', `p. ${page}`, '--deal', '1'));
    expect(cited).toMatchObject({ kind: 'pdf', page, pages: 3 });
  }
});

const CHECKLIST = [
  'Section: Legal',
  'The lock-up ratio is the same in the credit agreement and the term sheet',
  'The term sheet is signed',
  'The financial model has been audited',
].join('\n');

test('a checklist is read, previewed and brought in, and a check settles it', async () => {
  const read = done(await pc.json('import', 'items', '--read', '--text', CHECKLIST));
  expect(read.reading.reads.map((line: { k: string }) => line.k)).toEqual(['section', 'item', 'item', 'item']);
  const preview = done(await pc.json('import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST));
  expect(preview.items.total).toBe(3);
  expect(preview.asked).toEqual({ reword: 'done', same: 'done' });
  const brought = done(await pc.json('import', 'items', '--preview-handle', preview.preview));
  expect(brought).toMatchObject({ items: 3, deals: 1 });
  expect(done(await pc.json('items', '--deal', '1')).items).toHaveLength(3);

  const checked = done(await pc.json('check', '--deal', '1'));
  expect(checked).toMatchObject({ items: 3, newFindings: 1 });
  const standing = done(await pc.json('items', '--standing', '--deal', '1'));
  expect(standing.items.map((item: { standing: string }) => item.standing).sort()).toEqual(['finding', 'gap', 'satisfied']);
  expect(standing.counts).toMatchObject({ all: 3, finding: 1, gap: 1, satisfied: 1 });
  const gaps = done(await pc.json('gaps', '--deal', '1'));
  expect(gaps).toEqual([{ title: 'The financial model has been audited' }]);
  const counts = done(await pc.json('status', '--deal', '1')).counts;
  expect(counts.findings).toMatchObject({ total: 1, open: 1 });
});
