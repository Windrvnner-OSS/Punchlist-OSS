// @vitest-environment node
// The proof (#1739), work cut short: an action whose write never landed is listed as interrupted, then retried or
// discarded. The state is what a crash in the middle of a write leaves in the install's journal.
import { processDeadlines } from '../setup/processDeadlines';
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi, onTestFinished } from 'vitest';
import { buildProofProgram, profile, proofWait, stopHostsUnder } from '../cli/proof/program';
import { approved, done, startTeam, writeDataRoom } from '../cli/proof/team';
import { resolveInstall } from '../../src/host/install';
import { connectLocal } from '../../src/host/localSocket';
import { ownershipEndpoint } from '../../src/host/ownership';
import { processRunning } from '../../src/backend/processIdentity';
import { syncBuiltinESMExports } from 'node:module';
import { Operation, type Envelope } from '../../src/domain/model';
import { journalRecords, journalSeed } from '../adapters/journalFixtures';
import { setup } from '../cli/runnerHarness';
import { processTimeout } from './hostLifecycleHarness';

let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-crash-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

const stateReadCause = Object.assign(new Error('partage indisponible'), { provider: 'Stand-in', model: 'test-model' });

test.each([
  { thrown: new Error('state read failed', { cause: stateReadCause }),
    diagnostic: 'state read failed: partage indisponible', source: 'Stand-in (test-model)' },
  { thrown: null, diagnostic: 'null', source: undefined },
])('a failed current-deal read keeps $diagnostic and the saved choice', async ({ thrown, diagnostic, source }) => {
  const { go, home, out, err, wrote } = setup();
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  expect(await go('open', '1')).toBe(0);
  const state = path.join(home, 'cli.json');
  const saved = readFileSync(state, 'utf8');
  const read = fs.readFileSync;
  const blocked = vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
    if (file === state) throw thrown;
    return read(file, options);
  });
  syncBuiltinESMExports();
  try {
    expect(await go('questions')).toBe(1);
    expect(await go('questions', '--format', 'json')).toBe(1);
  } finally {
    blocked.mockRestore();
    syncBuiltinESMExports();
  }
  expect(readFileSync(state, 'utf8')).toBe(saved);
  expect(wrote('ListQuestions')).toEqual([]);
  expect.soft(err.at(-1)).toContain(diagnostic);
  const message = `${state} could not be read. Pass --deal <number or name> to bypass the saved selection.`;
  const result = JSON.parse(out.at(-1)!);
  expect(result).toMatchObject({ ok: false, error: { message, cause: expect.stringContaining(diagnostic) } });
  if (source) {
    expect(err.at(-1)).toContain(source);
    expect(result.error.cause).toContain(source);
  }
}, processTimeout);

const RETRIED = 'op_01M93VM8BB93X6NZC17B12NRZ1';
const DISCARDED = 'op_01M93VM8BB93X6NZC17B12NRZ2';

/** Write a response that never landed: the journal holds its action as pending in a window that is gone. */
function leaveUnfinished(
  journal: Record<string, Envelope>, template: string, question: { id: string; rev: number }, text: string, id: string,
) {
  const key = Object.keys(journal).find((name) => name.endsWith(template)) as string;
  const { results: _r, resultRevs: _v, resultAt: _a, settledAt: _s, ...rest } = Operation.parse(journal[key].data);
  journal[key.replace(template, id)] = {
    ...journal[key],
    data: {
      ...rest, id, state: 'pending', window: 'gone',
      input: { ...(rest.input as Record<string, unknown>), response: text },
      targets: [question.id], baseRevs: { [question.id]: question.rev },
    },
  };
}

/** The detached proof host can outlive the stop command, especially on a busy Windows runner. */
async function stopProofHost(home: string, pidFile: string, endpoint: string) {
  const pid = await vi.waitFor(() => {
    const found = Number(readFileSync(pidFile, 'utf8'));
    expect(Number.isSafeInteger(found) && found > 0).toBe(true);
    expect(processRunning(found)).toBe(true);
    return found;
  }, proofWait('the live host PID to be recorded'));
  await stopHostsUnder(home);
  await vi.waitFor(() => expect(processRunning(pid)).toBe(false), proofWait('the detached host process to exit'));
  await vi.waitFor(async () => {
    await expect(connectLocal(endpoint).then((socket) => socket.destroy())).rejects.toMatchObject({
      code: expect.stringMatching(/^(ENOENT|ECONNREFUSED)$/),
    });
  }, proofWait('the stopped host endpoint to close'));
}

test('a write cut short is listed as interrupted, then retried, and another is discarded', async () => {
  const home = path.join(root, 'pc');
  const pidFile = path.join(root, 'host.pid');
  const preload = path.join(root, 'host-pid.cjs');
  writeFileSync(preload, [
    "const { basename } = require('node:path');",
    "const { writeFileSync } = require('node:fs');",
    "if (basename(process.argv[1] || '') === 'host.mjs') {",
    "  writeFileSync(process.env.PUNCHLIST_PROOF_PID_FILE, String(process.pid));",
    "}",
  ].join('\n'));
  const pc = profile(program.file, home, {
    NODE_OPTIONS: '--require=' + JSON.stringify(preload), PUNCHLIST_PROOF_PID_FILE: pidFile,
  });
  await startTeam(pc, root, writeDataRoom(root));
  done(await pc.json('add', 'questions', '--text', 'Who holds the permits?', '--deal', '1'));
  done(await pc.json('add', 'questions', '--text', 'Where is the site?', '--deal', '1'));
  const asked = done(await pc.json('questions', '--deal', '1')).items;
  const first = done(await pc.json('answer', 'questions', asked[0].id, 'First', '--deal', '1')).opId;
  const second = done(await pc.json('answer', 'questions', asked[1].id, 'Second', '--deal', '1')).opId;
  const now = done(await pc.json('questions', '--deal', '1')).items;

  // the host dies; what it left in the journal is two writes that never landed
  const install = resolveInstall({ appData: path.dirname(home), env: { PUNCHLIST_HOME: home } });
  const endpoint = await ownershipEndpoint(install);
  const peer = await connectLocal(endpoint);
  peer.destroy();
  await stopProofHost(home, pidFile, endpoint);
  const opsFile = readdirSync(path.join(home, 'local')).find((name) => name.startsWith('ops-')) as string;
  const file = path.join(home, 'local', opsFile);
  const journal = journalRecords(readFileSync(file));
  leaveUnfinished(journal, first, now[0], 'Late first', RETRIED);
  leaveUnfinished(journal, second, now[1], 'Late second', DISCARDED);
  writeFileSync(file, journalSeed(journal));

  const login = await pc.run(['login'], 'sk-proof\n');
  expect(login.code, login.stdout + login.stderr).toBe(0);
  const listed = done(await pc.json('status', '--deal', '1')).interrupted;
  expect(listed.map((row: { id: string }) => row.id).sort()).toEqual([RETRIED, DISCARDED].sort());
  done(await pc.json('retry', RETRIED));
  expect(done(await pc.json('questions', '--deal', '1')).items.find((row: { id: string }) => row.id === asked[0].id))
    .toMatchObject({ response: 'Late first' });
  await approved(pc, 'discard', DISCARDED);
  expect(done(await pc.json('status', '--deal', '1')).interrupted).toEqual([]);
  expect(done(await pc.json('questions', '--deal', '1')).items.find((row: { id: string }) => row.id === asked[1].id))
    .toMatchObject({ response: 'Second' });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
