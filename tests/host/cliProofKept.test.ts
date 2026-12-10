// @vitest-environment node
// The proof (#1739), an edit kept aside: a log adopted from a file, saved over while the app updated it, comes back at
// the next update; a row that reads like two others is placed by choice.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { waitedTestTimeout } from '../deadlines';
import { windowsPath } from '../../src/domain/sheets';
import { datedWorkbookNames } from '../backend/qaLogWorkingFiles';
import { approved, done, startTeam, writeDataRoom } from '../cli/proof/team';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-kept-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, waitedTestTimeout);

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const TWICE = 'Is the lease assignable?';

test('a kept edit on a row that reads like two others is placed where the person says', async () => {
  const pc = profile(program.file, path.join(root, 'pc'));
  await startTeam(pc, root, writeDataRoom(root));
  const folder = path.join(root, 'questions');
  mkdirSync(folder);
  const log = path.join(folder, 'Q&A log.csv');
  const rows = Array.from({ length: 10 }, (_, k) => `${k + 1},Question ${k + 1}: confirm item ${k + 1},,`);
  writeFileSync(log, ['No.,Question,Response,Notes', ...rows, `,${TWICE},,`, `,${TWICE},,`].join('\r\n') + '\r\n');
  const preview = done(await pc.json('import', 'questions', '--preview', '-f', log, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', log, '--preview-id', preview.previewId, '--deal', '1');
  done(await pc.json('log', '--adopt', '--path', log, '-f', log, '--deal', '1'));

  // the app answers a question, and its update files the log as it was in the archive
  const [first] = done(await pc.json('questions', '--deal', '1')).items;
  done(await pc.json('answer', 'questions', first.id, 'Done', '--deal', '1'));
  done(await pc.json('log', '--retry', '--deal', '1'));
  const archive = path.join(folder, readdirSync(folder).find((name) => /archive/i.test(name)) as string);
  const snapshots = datedWorkbookNames(archive).filter((name) => path.extname(name) === '.csv');
  expect(snapshots).toHaveLength(1);
  const [entry] = snapshots;
  const base = readFileSync(path.join(archive, entry));

  // someone's save, made from that archived version, was set aside by an update that raced it
  const theirs = base.toString('utf8').split('\r\n').map((line,
    at) => (at === 11 ? `,${TWICE},Yes,` : line)).join('\r\n');
  const prefix = `~qa-log-${sha(Buffer.from(windowsPath('Q&A log.csv')))}`;
  const aside = `${prefix}.abcdef01.${sha(Buffer.from(entry))}.${sha(base)}.old`;
  writeFileSync(path.join(folder, aside), theirs);

  // a set-aside edit is brought in once it is a minute old by the folder's clock
  const asked = await until('the kept edit to ask where it goes', async () => {
    await pc.json('log', '--retry', '--deal', '1');
    return pc.json('log', '--deal', '1');
  }, (result) => result.body?.data?.needsPlacing?.length > 0, 120);
  const [ask] = asked.body.data.needsPlacing;
  expect(ask).toMatchObject({ text: TWICE, rows: [{ row: 12 }, { row: 13 }] });
  const placed = done(await pc.json('place', 'edits', '--choices', JSON.stringify([{ file: ask.file, hash: ask.hash,
    row: 12 }]),
    '--deal', '1'));
  expect(placed).toMatchObject({ kind: 'updated' });
  const lines = readFileSync(log, 'utf8').split('\r\n');
  expect(lines[11]).toContain('Yes');
  expect(lines[12]).not.toContain('Yes');
  expect(done(await pc.json('log', '--deal', '1')).needsPlacing).toEqual([]);
}, processTimeout * 6);
