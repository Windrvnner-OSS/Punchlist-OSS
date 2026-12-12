// @vitest-environment node
// The proof (#1739), the data room side: deals, folders, documents, draft families and search, by commands alone.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  FIRST_REVISION, FIRST_REVISION_BYTES, READ_REVISIONS, SECOND_REVISION, SECOND_REVISION_BYTES,
} from '../cli/proof/documentScenario';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { pdf, put } from '../e2e/kit';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-room-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

const docsOf = async () => done(await pc.json('docs', '--deal', '1')).items as { doc: string; docId: string }[];
test('draft versions are grouped into a family, linked, unlinked and the current one chosen', async () => {
  pc = profile(program.file, path.join(root, 'pc'));
  const vdr = writeDataRoom(root);
  put(vdr, `02 Drafts/${FIRST_REVISION}`, FIRST_REVISION_BYTES);
  put(vdr, `02 Drafts/${SECOND_REVISION}`, SECOND_REVISION_BYTES);
  put(vdr, '02 Drafts/Side letter (draft).pdf', pdf('side letter draft', 1));
  await startTeam(pc, root, vdr, 6);
  done(await pc.json('scan', 'docs', '--deal', '1'));
  const byName = Object.fromEntries((await docsOf()).map((d) => [d.doc, d]));
  const v1 = byName[FIRST_REVISION];
  const v2 = byName[SECOND_REVISION];
  done(await pc.json('ask', '--message', READ_REVISIONS, '--deal', '1'));
  const findFamily = async () => done(await pc.json('families', '--document', v1.docId, '--deal', '1')).families[0];
  const family = await until('both revisions to settle', findFamily, (row) => row?.drafts.length === 2);
  const names = family.drafts.map((draft: { path: string }) => path.basename(draft.path));
  expect([...names].sort()).toEqual([FIRST_REVISION, SECOND_REVISION]);
  // Task 3 of the family plan: the label is the members' shared name with the written dates removed.
  expect(family.name).toBe('Credit Agreement.pdf');
  expect(family.drafts[0].clues.map((clue: { kind: string }) => clue.kind)).toEqual(
    expect.arrayContaining(['File name', 'Folder', 'created', 'modified']));
  done(await pc.json('set', 'current', '--doc', v1.docId, '--deal', '1'));
  const current = done(await pc.json('families', '--document', v1.docId, '--deal', '1')).families[0];
  expect(current.drafts.find((draft: { docId: string }) => draft.docId === v1.docId).current).toBe(true);
  done(await pc.json('unlink', 'docs', '--docs', JSON.stringify([v1.docId, v2.docId]), '--deal', '1'));
  expect(await findFamily()).toBeUndefined();
  const side = byName['Side letter (draft).pdf'];
  done(await pc.json('link', 'docs', '--docs', JSON.stringify([v1.docId, side.docId]), '--deal', '1'));
  const linked = done(await pc.json('families', '--document', side.docId, '--deal', '1')).families[0];
  expect(linked.drafts.map((draft: { docId: string }) => draft.docId).sort()).toEqual([v1.docId, side.docId].sort());
}, processTimeout);

test('a file is attached, folders are added, removed, restored and located, and the deal is scanned', async () => {
  const outside = path.join(root, 'outside');
  put(outside, 'Side.pdf', pdf('side letter', 1));
  const attached = done(await pc.json('add', 'docs', '-f', path.join(outside, 'Side.pdf'), '--deal', '1'));
  expect(attached).toMatchObject({ doc: 'Side.pdf', docId: expect.stringMatching(/^doc_/) });
  const second = path.join(root, 'room2');
  put(second, 'Legal/Permit.pdf', pdf('permit', 1));
  const preview = done(await pc.json('add', 'folders', '--preview', '--paths', JSON.stringify([second]), '--deal',
    '1'));
  expect(preview).toEqual([expect.objectContaining({ path: second, files: 1, alreadyListed: false })]);
  done(await pc.json('add', 'folders', '--folders', JSON.stringify([{ path: second, label: 'Second room' }]),
    '--deal', '1'));
  await until('the second room to be indexed', docsOf, (docs) => docs.some((d) => d.doc === 'Permit.pdf'));
  await until('indexing to settle', () => pc.json('status', '--deal', '1'),
    (r) => r.body?.data?.indexing?.indexed === r.body?.data?.indexing?.files);
  // `index` starts a pass only while the deal is indexing; once it is ready the command says so and names the way on
  const indexed = await pc.json('index', '--deal', '1');
  if (indexed.body.ok) expect(indexed.body.data).toEqual({ started: true });
  else {
    expect(indexed.body.error).toMatchObject({
      code: 'rejected', message: expect.stringMatching(/^The deal is not being indexed/),
    });
  }
  done(await pc.json('edit', 'deals', '--folder', JSON.stringify({ path: second, label: 'Permits' }), '--deal', '1'));
  await approved(pc, 'remove', 'folders', '--path', second, '--deal', '1');
  done(await pc.json('restore', 'folders', '--path', second, '--deal', '1'));
  expect(done(await pc.json('folders', '--deal', '1'))).toEqual([]);

  const moved = path.join(root, 'room2-moved');
  renameSync(second, moved);
  const missing = await until('the moved folder to be missing', () => pc.json('folders', '--deal', '1'),
    (r) => r.body?.data?.length > 0);
  expect(missing.body.data[0]).toMatchObject({ folder: second, reason: 'missing' });
  const located = done(await pc.json('locate', 'folders', '--folder', second, '--path', moved, '--deal', '1'));
  expect(located.candidates).toEqual([expect.objectContaining({ folder: second, local: moved })]);

  done(await pc.json('scan', 'docs', '--deal', '1'));
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
