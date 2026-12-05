// @vitest-environment node
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Plugin } from 'vite';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';
import { replaceFixtureSource } from './fixtureSource';
import {
  buildFixture, cleanFixture, fixture, processHost, processTimeout, seed,
} from './hostLifecycleHarness';

const execute = promisify(execFile);
let host: string;
let program: string;

// The program connects as an outside client, which the control file switches on only at build time.
const outsideOn: Plugin = {
  name: 'outside-access-on',
  transform(source, id) {
    if (!id.endsWith('/src/control.ts')) return;
    return replaceFixtureSource(source, 'outsideAccess = flag(false', 'outsideAccess = flag(true');
  },
};

beforeAll(async () => {
  host = await buildFixture();
  mkdirSync('out', { recursive: true });
  program = mkdtempSync(path.resolve('out/cli-program-'));
  await buildCli(program, [outsideOn]);
}, processTimeout * 2);

afterAll(() => {
  cleanFixture(host);
  rmSync(program, { recursive: true, force: true });
});

function punchlist(home: string, ...argv: string[]) {
  const file = path.join(program, 'punchlist.mjs');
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
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('punchlist open <deal>');
}, processTimeout);
