// @vitest-environment node
// The proof for very long deal-folder paths: a document nested past what Windows' older programs open (260
// characters for the whole path) is added, indexed, read, searched, cited and converted like any other.
import { processDeadlines } from '../setup/processDeadlines';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { done, startTeam, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import { pdf } from '../e2e/kit';
import { processTimeout } from './hostLifecycleHarness';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
let pc: Pc;
const workbookName = 'Diligence request tracker with every open item for the lender group.xlsx';
const docsOf = async () => done(await pc.json('docs', '--deal', '1')).items as
  { doc: string; docId: string; pages: number }[];
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-long-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

/** Windows opens a path past 260 characters only in its extended form; this is how the fixture itself is written. */
const extended = (file: string) => (process.platform === 'win32' ? `\\\\?\\${path.resolve(file)}` : file);

/** A folder chain of about 330 characters under the data room, the way a VDR export nests a report. */
const deepFolder = (vdr: string) => path.join(vdr, ...Array.from({ length: 6 },
  (_, at) => `${at + 1}0 Section folder with a long descriptive name that an export tool keeps`));

test('a document under a path past 260 characters is read and cited', async () => {
  const vdr = path.join(root, 'vdr');
  const deep = deepFolder(vdr);
  mkdirSync(extended(deep), { recursive: true });
  const file = path.join(deep, 'Quality of earnings report - final draft for the lender group.pdf');
  expect(file.length).toBeGreaterThan(300);
  writeFileSync(extended(file), pdf('quality of earnings adjusted ebitda 41.2 million', 2));
  mkdirSync(path.join(vdr, '01 Short'), { recursive: true });
  writeFileSync(path.join(vdr, '01 Short', 'Cover.pdf'), pdf('cover note', 1));
  const unhandled = path.join(root, 'unhandled.jsonl');
  pc = profile(program.file, path.join(root, 'pc'), { PUNCHLIST_PROOF_UNHANDLED: unhandled });
  const status = await startTeam(pc, root, vdr, 2);
  expect(status.indexing).toMatchObject({ files: 2, indexed: 2, stalled: false });

  const docs = await docsOf();
  const long = docs.find((d) => d.doc.startsWith('Quality of earnings'))!;
  expect(long.pages).toBe(2);
  const read = done(await pc.json('read', 'files', '--doc', long.doc, '--doc-id', long.docId, '--page', '1',
    '--deal', '1'));
  expect(readFileSync(extended(read.path)).toString('latin1')).toContain('adjusted ebitda');
  const cited = done(await pc.json('read', 'pages', '--doc', long.doc, '--doc-id', long.docId, '--loc', 'p. 2',
    '--deal', '1'));
  expect(cited).toMatchObject({ kind: 'pdf', page: 2, pages: 2 });
}, processTimeout);

office('a workbook in a linked folder under a long path is indexed', async () => {
  const vdr = path.join(root, 'vdr-xlsx');
  const deep = deepFolder(vdr);
  mkdirSync(extended(deep), { recursive: true });
  const { file: source } = await qaWorkbook(root, 5);

  copyFileSync(source, extended(path.join(deep, workbookName)));
  done(await pc.json('add', 'folders', '--folders', JSON.stringify([{ path: vdr, label: 'Tracker room' }]),
    '--deal', '1'));
  await until('the workbook to be indexed', docsOf, (rows) => rows.some((doc) => doc.doc === workbookName));
}, processTimeout);

office('the workbook under a long path is converted and read by sheet', async () => {
  const attached = (await docsOf()).find((doc) => doc.doc === workbookName)!;
  const sheet = done(await pc.json('read', 'sheets', '--doc', attached.doc, '--doc-id', attached.docId, '--sheet',
    'Q&A', '--rows', '{"first":1,"last":3}', '--columns', '{"first":1,"last":3}', '--deal', '1'));
  expect(sheet).toMatchObject({ sheet: 'Q&A', rowCount: 6, columnCount: 3 });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
