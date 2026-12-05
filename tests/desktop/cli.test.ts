// @vitest-environment node
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, test } from 'vitest';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';
import {
  buildFixture, cleanFixture, fixture, processHost, processTimeout, seed,
} from './hostLifecycleHarness';

const execute = promisify(execFile);
let host: string;
let program: string | undefined;

beforeAll(async () => {
  host = await buildFixture();
  mkdirSync('out', { recursive: true });
  program = mkdtempSync(path.resolve('out/cli-program-'));
  await buildCli(program);
}, processTimeout * 2);

afterAll(() => {
  cleanFixture(host);
  if (program) rmSync(program, { recursive: true, force: true });
});

function punchlist(home: string, ...argv: string[]) {
  const file = path.join(program as string, 'punchlist.mjs');
  return execute('node', [file, ...argv], { env: { ...process.env, PUNCHLIST_HOME: home } })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }))
    .catch((error: { code: number; stdout: string; stderr: string }) => error);
}

test('the built program lists deals, opens one and reads its questions from a running host', async () => {
  const options = fixture();
  await seed(options);
  await processHost(options, undefined, {}, undefined, host);

  const deals = await punchlist(options.home, 'deals', '--format', 'json');
  expect(deals.code).toBe(0);
  expect(JSON.parse(deals.stdout)).toMatchObject({
    ok: true, command: 'deals', data: { items: [{ number: 1, name: 'Project Journal fixture' }], total: 1 },
  });

  expect((await punchlist(options.home, 'open', '1')).code).toBe(0);
  const questions = await punchlist(options.home, 'questions', '--format', 'json');
  expect(JSON.parse(questions.stdout)).toMatchObject({
    ok: true, deal: { number: 1, name: 'Project Journal fixture' }, data: { items: [{ text: 'Original' }] },
  });
}, processTimeout);

test('help and a mistyped command need no host and exit 0 and 2', async () => {
  const home = fixture().home;
  const help = await punchlist(home, 'questions', '--help');
  expect(help.code).toBe(0);
  expect(help.stdout).toContain('Usage: punchlist questions');
  expect((await punchlist(home, 'qestions')).code).toBe(2);
});

test('a deal-scoped command with no deal chosen says how to choose one', async () => {
  const options = fixture();
  await seed(options);
  await processHost(options, undefined, {}, undefined, host);
  const result = await punchlist(options.home, 'questions');
  expect(result.code).toBe(2);
  expect(result.stderr).toContain('punchlist open <deal>');
}, processTimeout);

test('a receipt printed by one run is approved by the next, a separate process', async () => {
  const options = fixture();
  const { questionId } = await seed(options);
  await processHost(options, undefined, {}, undefined, host);

  const described = await punchlist(
    options.home, 'delete', 'questions', questionId, '--deal', '1', '--format', 'json',
  );
  expect(described.code).toBe(3);
  const { data } = JSON.parse(described.stdout);
  expect(data).toMatchObject({ kind: 'confirmation', affected: [{ id: questionId }] });

  const approved = await punchlist(options.home, 'delete', 'questions', '--approve', data.receipt, '--format', 'json');
  expect(approved.code).toBe(0);
  expect(JSON.parse(approved.stdout).data).toMatchObject({ undo: { command: 'undo' } });
  const again = await punchlist(options.home, 'delete', 'questions', '--approve', data.receipt);
  expect(again.code).toBe(1);
  expect(again.stderr).toContain('without --approve');
}, processTimeout);
