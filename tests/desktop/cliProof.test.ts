// @vitest-environment node
// The proof (#1739): the built program, run as separate processes in a fresh profile with a scripted model, does the
// whole pipeline. Nothing is seeded in process; every record is made by a command.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { pdf, put } from '../e2e/kit';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-run-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

test('a new team starts and reads a data room through the program alone', async () => {
  const pc = profile(program.file, path.join(root, 'pc-a'), { PUNCHLIST_PROOF_UNHANDLED: path.join(root, 'unhandled.jsonl') });
  const shared = path.join(root, 'shared');
  const vdr = path.join(root, 'vdr');
  mkdirSync(shared);
  put(vdr, '01 Finance/Credit Agreement.pdf', pdf('credit agreement lock-up 1.25x', 3));
  put(vdr, '01 Finance/Term sheet (signed).pdf', pdf('term sheet lock-up 1.30x signed', 2));
  put(vdr, '09 Misc/Lunch menu.pdf', pdf('lunch menu'));

  expect((await pc.run(['login'], 'sk-proof\n')).code).toBe(0);
  const team = await pc.json('team', '--folder', shared);
  expect(team.code, team.stdout + team.stderr).toBe(0);
  const made = await pc.json('add', 'deals', '--name', 'Proseware', '--folders', JSON.stringify([{ path: vdr }]));
  expect(made.code, made.stdout + made.stderr).toBe(0);
  expect((await pc.run(['open', 'Proseware'])).code).toBe(0);
  const indexed = await until('indexing to end', () => pc.json('status', '--deal', '1'),
    (r) => r.body?.data?.deal?.stage === 'ready' && r.body.data.indexing?.files === 3);
  expect(indexed.body.data.indexing).toMatchObject({ files: 3, indexed: 3, stalled: false });
  const scan = await pc.json('scan', 'docs');
  expect(scan.code, scan.stdout + scan.stderr).toBe(0);
  const docs = await pc.json('docs');
  expect(docs.code, docs.stdout + docs.stderr).toBe(0);
  expect(docs.body.data.items.map((d: { doc: string }) => d.doc).sort()).toEqual(
    ['Credit Agreement.pdf', 'Lunch menu.pdf', 'Term sheet (signed).pdf']);
}, processTimeout * 3);
