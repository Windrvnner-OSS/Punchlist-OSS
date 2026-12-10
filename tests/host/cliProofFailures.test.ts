// @vitest-environment node
// The proof (#1739), the failure log: a draft the model service cannot answer is listed by `punchlist failures` with
// what went wrong, read from the failure log's own files.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { finishRun } from '../../src/cli/entry';
import { ownTerminal } from '../../src/cli/terminal';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { waitedTestTimeout } from '../deadlines';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-failures-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, waitedTestTimeout);

test('a draft that fails is listed by the failures command with its cause', async () => {
  pc = profile(program.file, path.join(root, 'pc'), { PUNCHLIST_PROOF_UNHANDLED: path.join(root, 'unhandled.jsonl') });
  await startTeam(pc, root, writeDataRoom(root));
  expect(done(await pc.json('failures'))).toEqual([]);
  const added = done(await pc.json('add', 'questions', '--text', 'PROOF-REFUSE: what is the lock-up?', '--deal', '1'));
  const drafted = done(await pc.json('draft', 'questions', '--question-id', added.id, '--deal', '1'));
  expect(drafted).toMatchObject({
    questionId: added.id, outcome: 'failed', error: expect.stringContaining('could not'),
  });
  const failures = done(await pc.json('failures'));
  // the draft's own line, beside the lines of the replies the model service gave on the way (their text kept whole)
  expect(failures).toContainEqual({ at: expect.any(String), what: 'draft', id: added.id, cause: drafted.error });
  expect(failures.every((line: { cause: string }) => line.cause)).toBe(true);
}, processTimeout * 4);

test.each(['text', 'json'])('an unexpected model exception keeps the full diagnostic in %s', async (format) => {
  let stdout = '';
  let stderr = '';
  const terminal = ownTerminal({
    stdout: new PassThrough().on('data', (chunk) => {
      stdout += String(chunk);
    }),
    stderr: new PassThrough().on('data', (chunk) => {
      stderr += String(chunk);
    }),
  });
  const body = 'Échec du modèle.\r\n\tRéessayez après la vérification.\u2028Merci.\rDernier essai.\nTerminé.';
  const refusal = Object.assign(new Error(body), { provider: 'Test service', model: 'test-model' });
  const message = `Unexpected error: Test service (test-model): Drafting failed: ${body} | secondary diagnostic`;
  const code = await finishRun(terminal, ['deals', '--format', format], async () => {
    throw new AggregateError([new Error('secondary diagnostic')], 'Drafting failed', { cause: refusal });
  });
  expect(code).toBe(1);
  if (format === 'json') {
    expect(JSON.parse(stdout)).toMatchObject({
      ok: false, command: '', deal: null, error: { code: 'failed', message },
    });
    expect(stderr).toBe('');
  } else {
    const displayedMessage = message.replace('\rDernier', ' Dernier');
    const retryAdvice = 'Try again; if it keeps failing, run `punchlist status`.';
    expect(stderr).toBe(`${displayedMessage}\ncode: failed\n${retryAdvice}\n`);
    expect(stdout).toBe('');
  }
});
