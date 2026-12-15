// @vitest-environment node
// The proof (#1739): the built program, run as separate processes in a fresh profile with a scripted model, does the
// whole pipeline. Nothing is seeded in process; every record is made by a command.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-run-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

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
    const read = done(await pc.json('read', 'files', '--doc', credit.doc, '--doc-id', credit.docId, '--page',
      String(page), '--deal', '1'));
    expect(read).toMatchObject({ pages: 3, page });
    expect(readFileSync(read.path).toString('latin1')).toContain('credit agreement lock-up 1.25x');
    const cited = done(await pc.json('read', 'pages', '--doc', credit.doc, '--doc-id', credit.docId, '--loc',
      `p. ${page}`, '--deal', '1'));
    expect(cited).toMatchObject({ kind: 'pdf', page, pages: 3 });
  }
}, 180_000);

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
  expect(preview.asked).toEqual({ reword: 'done', same: 'done', workstream: 'done' });
  const brought = done(await pc.json('import', 'items', '--preview-handle', preview.preview));
  expect(brought).toMatchObject({ items: 3, deals: 1 });
  expect(done(await pc.json('items', '--deal', '1')).items).toHaveLength(3);

  const checked = done(await pc.json('check', '--deal', '1'));
  expect(checked).toMatchObject({ itemsInRound: 3, newFindings: 1 });
  const standing = done(await pc.json('items', '--standing', '--deal', '1'));
  expect(standing.items.map((item: { standing: string }) => item.standing).sort()).toEqual(['finding', 'gap',
    'satisfied']);
  expect(standing.counts).toMatchObject({ all: 3, finding: 1, gap: 1, satisfied: 1 });
  const gaps = done(await pc.json('gaps', '--deal', '1'));
  const gapItem = standing.items.find((item: { standing: string }) => item.standing === 'gap');
  expect(gaps).toEqual([{ id: gapItem.id, title: 'The financial model has been audited' }]);
  const counts = done(await pc.json('status', '--deal', '1')).counts;
  expect(counts.findings).toMatchObject({ total: 1, open: 1 });

  // the calls the check made are in this PC's usage log; the scripted model reports no counts, so each is unreported
  const usage = done(await pc.json('usage', '--deal', '1'));
  const runs = usage.entries.map((entry: { run: string }) => entry.run);
  expect(runs).toEqual(expect.arrayContaining(['checkAll']));
  const totals = Object.values(usage.byKind) as { calls: number; unreported: number; inputTokens: number }[];
  const sum = (field: 'calls' | 'unreported' | 'inputTokens') => totals.reduce((all, line) => all + line[field], 0);
  expect(sum('calls')).toBeGreaterThan(0);
  expect(sum('unreported')).toBe(sum('calls'));
  expect(sum('inputTokens')).toBe(0);
  const { entries } = done(await pc.json('calls', '--item', gapItem.id));
  expect(entries).toEqual(expect.arrayContaining([expect.objectContaining({
    agent: 'check', item: expect.arrayContaining([gapItem.id]), runId: expect.any(String),
    'gen_ai.request.model': expect.any(String), 'error.type': null,
  })]));
  expect(done(await pc.json('calls', '--run', entries[0].runId, '--item', gapItem.id)).entries).toEqual(
    entries.filter((entry: { runId: string }) => entry.runId === entries[0].runId),
  );
  // No draft has failed, so the failure log is empty.
  expect(done(await pc.json('failures'))).toEqual([]);
}, processTimeout);

test('check new runs the first pass after a check and writes nothing new, the open gap stays listed', async () => {
  const checked = done(await pc.json('check', 'new', '--deal', '1'));
  expect(checked).toMatchObject({
    written: [], gaps: [{ id: expect.any(String), title: 'The financial model has been audited' }],
  });
}, processTimeout);

test('a finding is read, reviewed, edited, closed, refreshed, deleted and restored, history kept', async () => {
  const [finding] = done(await pc.json('findings', '--deal', '1')).items;
  expect(finding).toMatchObject({ workstream: 'Legal', status: 'open', origin: 'ai' });
  expect(finding.sources[0]).toMatchObject({ doc: 'Credit Agreement.pdf', loc: 'p. 1' });
  done(await pc.json('review', 'findings', '--finding-id', finding.id, '--reviewed', '--deal', '1'));
  done(await pc.json('edit', 'findings', '--finding-id', finding.id, '--title', 'Lock-up differs', '--workstream',
    'Legal', '--body', JSON.stringify([['The agreement says 1.25x.', { cite: 1, before: ' ' }]]), '--deal', '1'));
  const edited = done(await pc.json('findings', finding.id, '--deal', '1'));
  expect(edited.body).toEqual([['The agreement says 1.25x.', { cite: 1, before: ' ' }]]);
  done(await pc.json('close', 'findings', finding.id, '--note', 'Settled with counsel', '--deal', '1'));
  const closed = done(await pc.json('findings', '--status', 'closed', '--deal', '1'));
  expect(closed.items[0]).toMatchObject({ title: 'Lock-up differs', status: 'closed', note: 'Settled with counsel' });
  done(await pc.json('reopen', 'findings', finding.id, '--deal', '1'));
  const lunch = done(await pc.json('docs', '--deal',
    '1')).items.find((d: { doc: string }) => d.doc === 'Lunch menu.pdf');
  done(await pc.json('add', 'sources', '--finding-id', finding.id, '--doc', lunch.doc, '--doc-id', lunch.docId,
    '--deal', '1'));
  done(await pc.json('refresh', 'findings', finding.id, '--deal', '1'));
  const history = done(await pc.json('history', '--kind', 'finding', '--record', finding.id, '--deal', '1'));
  expect(history.items.map((row: { kind: string }) => row.kind)).toEqual(expect.arrayContaining(['reviewed', 'note']));

  const added = done(await pc.json('add', 'findings', '--title', 'Permit gap', '--workstream', 'Regulatory',
    '--body', JSON.stringify(['No construction permit is in the data room.']), '--deal', '1'));
  expect(added.opId).toMatch(/^op_/);
  const found = done(await pc.json('findings', '--deal',
    '1')).items.find((row: { title: string }) => row.title === 'Permit gap');
  await approved(pc, 'delete', 'findings', found.id, '--deal', '1');
  expect(done(await pc.json('deleted', '--deal', '1')).items.map((row: { id: string }) => row.id)).toContain(found.id);
  done(await pc.json('restore', 'findings', found.id, '--deal', '1'));
  expect(done(await pc.json('findings', '--deal', '1')).items.map((row: { id: string }) => row.id)).toContain(found.id);
  expect(done(await pc.json('brief', '--deal', '1'))).toBeTruthy();
}, processTimeout);
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
