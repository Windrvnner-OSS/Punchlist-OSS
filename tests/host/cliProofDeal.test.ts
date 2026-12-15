// @vitest-environment node
// The proof (#1739), the deal's work: unresolved points, settled questions, exports and the memo.
import { processDeadlines } from '../setup/processDeadlines';
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { action, deals, setup } from '../cli/runnerHarness';
import { processTimeout } from './hostLifecycleHarness';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-deal-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

const CHECKLIST = [
  'Section: Legal',
  'The lock-up ratio is the same in the credit agreement and the term sheet',
  'The term sheet is signed',
  'The financial model has been audited',
].join('\n');

test('local save failures keep the thrown text in CLI text and JSON', async ({ onTestFinished }) => {
  const { go, home, out, err } = setup({
    reply: ({ name }) => name === 'GetDeal' ? action(deals[1]) : undefined,
  });
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  expect(await go('open', '1')).toBe(0);
  const state = path.join(home, 'cli.json');
  const saved = readFileSync(state, 'utf8');
  const ledger = path.join(home, 'deal-numbers');
  const rename = fs.renameSync;
  const mkdir = fs.mkdirSync;
  const blockSave = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === state) throw 'state storage unavailable';
    return rename(from, to);
  });
  const blockLedger = vi.spyOn(fs, 'mkdirSync').mockImplementation((folder, options) => {
    if (folder === ledger) {
      throw new Error('cannot open ledger folder', { cause: new Error('storage offline') });
    }
    return mkdir(folder, options);
  });
  const cases = [
    {
      args: ['open', 'Project Atlas Holdings'], message: 'cli.json could not be saved',
      cause: 'state storage unavailable',
    },
    { args: ['deals'], message: 'deal numbers could not be saved: cannot open ledger folder: storage offline' },
  ];
  try {
    for (const { args, message, cause } of cases) {
      expect(await go(...args)).toBe(1);
      expect(await go(...args, '--format', 'json')).toBe(1);
      expect.soft(err.at(-1)).toContain(message);
      const result = JSON.parse(out.at(-1)!);
      expect.soft(result).toMatchObject({ ok: false, error: { code: 'failed', message } });
      if (cause) {
        expect.soft(err.at(-1)).toContain(cause);
        expect.soft(result.error.cause).toContain(cause);
      }
    }
  } finally {
    blockLedger.mockRestore();
    blockSave.mockRestore();
  }
  expect(readFileSync(state, 'utf8')).toBe(saved);
}, processTimeout);

office('a checked checklist supports single-item rechecks and search', async () => {
  pc = profile(program.file, path.join(root, 'pc'), { PUNCHLIST_PROOF_UNHANDLED: path.join(root, 'unhandled.jsonl') });
  await startTeam(pc, root, writeDataRoom(root));
  const preview = done(await pc.json('import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST));
  done(await pc.json('import', 'items', '--preview-handle', preview.preview));
  done(await pc.json('check', '--deal', '1'));
  // one chosen item is checked again alone: the result names it, and the deal's last check is as it was
  const listed = done(await pc.json('items', '--standing', '--deal', '1'));
  const lockUp = listed.items.find((row: { text: string }) => row.text.includes('lock-up'));
  const again = done(await pc.json('check', lockUp.id, '--deal', '1'));
  // the lock-up item raised a finding, so its recheck is that finding's recheck, as in a deep check
  expect(again).toMatchObject({ itemsInRound: 0, findingsInRound: 1, standing: [{ id: lockUp.id }] });
  const unknown = await pc.json('check', 'i_000000000000000000000000', '--deal', '1');
  expect(unknown.body.ok).toBe(false);
  expect(unknown.body.error?.message).toContain('i_000000000000000000000000');

  // the finding the check raised, and the checklist item behind it, are found by the words they use
  const found = done(await pc.json('search', 'lock-up', '--deal', '1'));
  expect(found.counts).toMatchObject({ finding: 1, item: 1 });
  expect(found.hits.length).toBe(found.total);
}, processTimeout);

office('unresolved points become questions and settled questions close', async () => {
  const unresolved = done(await pc.json('add', 'unresolved', '--preview', '--deal', '1'));
  expect(unresolved.points.map((point: { kind: string }) => point.kind)).toEqual(['finding', 'gap']);
  const retried = done(await pc.json('retry', 'unresolved', '--points', JSON.stringify([unresolved.points[0]]),
    '--keys', JSON.stringify([unresolved.points[1].key]), '--deal', '1'));
  expect(retried.points).toHaveLength(2);
  const added = (await approved(pc, 'add', 'unresolved', '--points', JSON.stringify(unresolved.points), '--links',
    '[]', '--deal', '1')).data;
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
}, processTimeout);

office('questions export and a memo saves in both formats', async () => {
  const out = path.join(root, 'out');
  mkdirSync(out);
  done(await pc.json('export', 'questions', '--to', path.join(out, 'questions.xlsx'), '--deal', '1'));
  // one run saves the memo as both Word and PDF
  const saved = done(await pc.json('memo', '--to', path.join(out, 'memo.docx'), '--deal', '1'));
  expect(saved.files.map((file: { format: string }) => file.format)).toEqual(['docx', 'pdf']);
  for (const name of ['memo.docx', 'memo.pdf']) {
    expect(existsSync(path.join(out, name)) && statSync(path.join(out, name)).size).toBeGreaterThan(1000);
  }
}, processTimeout);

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
}, processTimeout);

office('an issues list is previewed, brought in and removed, and an import is undone', async () => {
  // Keep this proof separate from the earlier deal's background document checks.
  const { id: dealId } = done(await pc.json('add', 'deals', '--name', 'Issues List Proof', '--folders', '[]'));
  const text = ['Lock-up ratio differs between documents', 'Permit appeal is pending'].join('\n');
  const preview = done(await pc.json('import', 'issues', '--preview', '--text', text, '--deal', dealId));
  const titles = ['Lock-up ratio discrepancy', 'Pending permit appeal'];
  expect(preview.items).toMatchObject(text.split('\n').map((body, at) => ({ title: titles[at], text: body })));
  const importIssues = async () => done(await pc.json('import', 'issues', '--doc', JSON.stringify(preview.doc),
    '--points', JSON.stringify(preview.items), '--deal', dealId));
  const findings = async () => done(await pc.json('findings', '--deal', dealId)).items as {
    title: string; body: string[];
  }[];
  const brought = await importIssues();
  expect(brought).toMatchObject({ created: 2 });
  const stored = (await findings()).map(({ title, body }) => ({ title, body }));
  expect(stored).toEqual(text.split('\n').map((body, at) => ({ title: titles[at], body: [body] })));
  // The import's follow-up writes can delay undo on a loaded runner.
  const undone = await until('the import to be taken back', () => pc.json('undo', brought.undo.handle),
    (result) => result.code === 0);
  done(undone);
  expect(await findings()).toHaveLength(0);

  expect(await importIssues()).toMatchObject({ created: 2 });
  await approved(pc, 'remove', 'issues', '--list', '1', '--deal', dealId);
  expect(await findings()).toHaveLength(0);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
