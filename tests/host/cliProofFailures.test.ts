// @vitest-environment node
// The proof (#1739), the failure log: a draft the model service cannot answer is listed by `punchlist failures` with
// what went wrong, read from the failure log's own files.
import { processDeadlines } from '../setup/processDeadlines';
import fs, { mkdirSync, mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { TeamFolder } from '../../src/app/actions/teamFolder';
import { describeCatalog } from '../../src/app/catalog';
import type { Store } from '../../src/app/store';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { folderKeeper, saveSharedFolder } from '../../src/host/folderKeeper';
import { hostPlace } from '../../src/host/hostPlace';
import { resolveInstall } from '../../src/host/install';
import { action, setup } from '../cli/runnerHarness';
import { finishRun } from '../../src/cli/entry';
import { ownTerminal } from '../../src/cli/terminal';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { processTimeout } from './hostLifecycleHarness';

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

let program: { dir: string; file: string };
let root: string;
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-failures-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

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
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;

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

const originalDiagnostic = 'Accès refusé to folder-id-492.\nStorage detail: record-id-735.';
function selectionFailure(step: string) {
  const leaf = Object.assign(new Error(originalDiagnostic), { provider: 'Stand-in', model: 'folder-fixture' });
  return Object.assign(new Error(`${step} failed`, { cause: leaf }), { code: 'EACCES' });
}

function folderScenario(home: string, step: string) {
  const install = resolveInstall({ appData: home, env: {} });
  const { localPath } = install.places();
  const before = path.join(home, 'original');
  const target = path.join(home, 'target');
  const error = selectionFailure(step);
  mkdirSync(before);
  mkdirSync(target);
  writeFileSync(path.join(target, 'changes-fixture-_-0001.jsonl'), '');
  saveSharedFolder(localPath, before);
  const keeper = folderKeeper({
    localPath,
    start(folder) {
      if (folder === target && step === 'start') throw error;
      if (folder === target && step === 'save') {
        vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw error; });
      }
      return { folder, close: async () => {} };
    },
  });
  if (step === 'review') vi.mocked(readdirSync).mockImplementationOnce(() => { throw error; });
  if (step === 'write probe') {
    const write = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, ...args) => {
      if (typeof file === 'string' && path.dirname(file) === target) throw error;
      return write(file, ...args);
    });
  }
  return { install, keeper, target, before };
}

function expectFolderDiagnostic(format: string, cli: ReturnType<typeof setup>, step: string) {
  const output = format === 'json' ? JSON.parse(cli.out.join('')).error.message : cli.err.join('');
  // The terminal's existing safety formatting displays a line break as a space. The JSON message is verbatim.
  const displayed = format === 'text' ? originalDiagnostic.replace('\n', ' ') : originalDiagnostic;
  expect(output).toContain(`Stand-in (folder-fixture): ${step} failed: ${displayed}`);
  expect(output).not.toContain('you don’t have permission to it');
  expect(output).not.toContain('the records in it can’t be read');
}

const folderDiagnosticCases = [
  { scope: 'CLI', step: 'review' },
  { scope: 'CLI', step: 'write probe' },
  { scope: 'keeper', step: 'start' },
  { scope: 'keeper', step: 'save' },
].flatMap((scenario) => ['text', 'json'].map((format) => ({ ...scenario, format })));

test.each(folderDiagnosticCases)(
  '$scope keeps the exact $step diagnostic and the original runtime ($format)',
  async ({ format, step }) => {
    const home = mkdtempSync(path.join(tmpdir(), 'punchlist-team-errors-'));
    const { install, keeper, target, before } = folderScenario(home, step);
    try {
      expect(await keeper.openReady()).toBe(true);
      const place = hostPlace(install, () => keeper.state(), (folder) => keeper.use(folder));
      const store = { services: { place } } as Store;
      const cli = setup({
        rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS,
        async reply({ name, input }) {
          expect(name).toBe('TeamFolder');
          const result = await TeamFolder.run(store, input as { folder?: string });
          return result.ok ? action(result.value) : result;
        },
      });
      expect(await cli.go('team', '--folder', target, '--format', format)).not.toBe(0);
      expectFolderDiagnostic(format, cli, step);
      expect(keeper.backend()?.folder).toBe(before);
      expect(install.places().sharedPath).toBe(before);
      expect(await cli.go('team', '--format', format)).toBe(0);
    } finally {
      vi.restoreAllMocks();
      vi.mocked(readdirSync).mockClear();
      await keeper.drain();
      rmSync(home, { recursive: true, force: true });
    }
  },
);
