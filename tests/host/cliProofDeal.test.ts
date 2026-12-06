// @vitest-environment node
// The proof (#1739), the deal's work: unresolved points, settled questions, exports and the memo.
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import { processTimeout } from './hostLifecycleHarness';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-deal-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

const CHECKLIST = [
  'Section: Legal',
  'The lock-up ratio is the same in the credit agreement and the term sheet',
  'The term sheet is signed',
  'The financial model has been audited',
].join('\n');

office('unresolved points become questions, settled questions close, and the work is exported', async () => {
  pc = profile(program.file, path.join(root, 'pc'), { PUNCHLIST_PROOF_UNHANDLED: path.join(root, 'unhandled.jsonl') });
  await startTeam(pc, root, writeDataRoom(root));
  const preview = done(await pc.json('import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST));
  done(await pc.json('import', 'items', '--preview-handle', preview.preview));
  done(await pc.json('check', '--deal', '1'));

  // the finding the check raised, and the checklist item behind it, are found by the words they use
  const found = done(await pc.json('search', 'lock-up', '--deal', '1'));
  expect(found.counts).toMatchObject({ finding: 1, item: 1 });
  expect(found.hits.length).toBe(found.total);

  const unresolved = done(await pc.json('add', 'unresolved', '--preview', '--deal', '1'));
  expect(unresolved.points.map((point: { kind: string }) => point.kind)).toEqual(['finding', 'gap']);
  const retried = done(await pc.json('retry', 'unresolved', '--points', JSON.stringify([unresolved.points[0]]),
    '--keys', JSON.stringify([unresolved.points[1].key]), '--deal', '1'));
  expect(retried.points).toHaveLength(2);
  const added = done(await pc.json('add', 'unresolved', '--points', JSON.stringify(unresolved.points), '--links',
    '[]', '--deal', '1'));
  expect(added).toMatchObject({ added: 2, linked: 0 });
  const questions = done(await pc.json('questions', '--deal', '1'));
  expect(questions.counts.all).toBe(2);

  // a question asked about a finding is settled once a person closes that finding
  const [finding] = done(await pc.json('findings', '--deal', '1')).items;
  done(await pc.json('close', 'findings', finding.id, '--note', 'Settled with counsel', '--deal', '1'));
  const settled = done(await pc.json('close', 'settled', '--preview', '--deal', '1'));
  expect(settled.items).toHaveLength(1);
  const closing = await approved(pc, 'close', 'settled', '--question-ids',
    JSON.stringify(settled.items.map((row: { questionId: string }) => row.questionId)), '--deal', '1');
  expect(closing.data).toBeDefined();
  expect(done(await pc.json('questions', '--status', 'closed', '--deal', '1')).items).toHaveLength(1);
  const out = path.join(root, 'out');
  mkdirSync(out);
  done(await pc.json('export', 'questions', '--to', path.join(out, 'questions.xlsx'), '--deal', '1'));
  done(await pc.json('export', 'findings', '--to', path.join(out, 'findings.xlsx'), '--deal', '1'));
  for (const name of ['memo.docx', 'memo.pdf']) {
    done(await pc.json('memo', '--to', path.join(out, name), '--deal', '1'));
    expect(existsSync(path.join(out, name)) && statSync(path.join(out, name)).size).toBeGreaterThan(1000);
  }
}, processTimeout * 3);

office('checklist items are listed, added, grouped, turned off and on, and a firm list is brought in', async () => {
  const list = { layer: 'sector', name: 'Solar', items: [{ text: 'The panels carry a warranty' },
    { text: 'The site is surveyed' }] };
  done(await pc.json('add', 'lists', '--list', JSON.stringify(list)));
  // the list goes out as the Excel template and the same file previews back item for item
  const template = path.join(root, 'items.xlsx');
  done(await pc.json('export', 'items', '--layer', 'sector', '--name', 'Solar', '--to', template));
  const again = done(await pc.json('import', 'items', '--preview', '--layer', 'sector', '--name', 'Solar',
    '--path', template));
  expect(again.items.items.map((item: { text: string }) => item.text)).toEqual(list.items.map((item) => item.text));
  const wanted = list.items.map((item) => ({ ...item, from: [{ layer: 'sector', value: 'Solar' }] }));
  done(await pc.json('add', 'items', '--items', JSON.stringify(wanted), '--deal', '1'));
  const items = done(await pc.json('items', '--deal', '1')).items as { id: string; text: string }[];
  expect(items.map((item) => item.text)).toEqual(expect.arrayContaining(list.items.map((item) => item.text)));
  const [one, two] = items.filter((item) => list.items.some((added) => added.text === item.text));
  done(await pc.json('group', 'items', '--groups', JSON.stringify([{ id: one.id, section: 'Equipment',
    subsection: 'Panels' }]),
    '--deal', '1'));
  expect(done(await pc.json('items', one.id, '--deal', '1'))).toMatchObject({ section: 'Equipment',
    subsection: 'Panels' });
  done(await pc.json('disable', 'items', '--off', JSON.stringify([two.id]), '--deal', '1'));
  expect(done(await pc.json('items', '--standing', '--filter', 'off', '--deal', '1')).items).toHaveLength(1);
  done(await pc.json('enable', 'items', '--on', JSON.stringify([two.id]), '--deal', '1'));
  expect(done(await pc.json('items', '--standing', '--filter', 'off', '--deal', '1')).items).toHaveLength(0);
}, processTimeout * 3);

office('an issues list is previewed, brought in and removed, and an import is undone', async () => {
  const text = ['Lock-up ratio differs between documents', 'Permit appeal is pending'].join('\n');
  const preview = done(await pc.json('import', 'issues', '--preview', '--text', text, '--deal', '1'));
  expect(preview.items).toHaveLength(2);
  const brought = done(await pc.json('import', 'issues', '--doc', JSON.stringify(preview.doc),
    '--points', JSON.stringify(preview.items), '--deal', '1'));
  expect(brought).toMatchObject({ created: 2 });
  const issues = (await pc.json('findings', '--deal', '1')).body.data.items.filter((f: { title: string }) =>
    /Lock-up ratio differs between documents|Permit appeal/.test(f.title));
  expect(issues).toHaveLength(2);
  // taking the import back removes its findings, and bringing it in again lets the list be removed as a whole
  // the import's own follow-up work may still be writing; the undo is refused until nothing changed since
  const undone = await until('the import to be taken back', () => pc.json('undo', brought.undo.handle),
    (result) => result.code === 0, 150);   // a loaded runner finishes the follow-up work later than 60 seconds
  done(undone);
  expect((await pc.json('findings', '--deal', '1')).body.data.items.some((f: { title: string }) =>
    f.title === 'Permit appeal is pending')).toBe(false);
  done(await pc.json('import', 'issues', '--doc', JSON.stringify(preview.doc), '--points',
    JSON.stringify(preview.items),
    '--deal', '1'));
  await approved(pc, 'remove', 'issues', '--list', '1', '--deal', '1');
}, processTimeout * 3);
