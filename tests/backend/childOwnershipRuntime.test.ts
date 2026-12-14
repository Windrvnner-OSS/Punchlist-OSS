import type { ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import type { ToolExecFile } from '../../src/backend/toolProcess';
import { killCli, startCli } from '../host/cliProofStopKit';
import { forwardOwnedExecFile, forwardOwnedExecFileSync, runChild } from '../processChild';
import * as group from '../processChildGuardGroup';
import { registerLadderProbes } from './childOwnershipLadderProbes';

const fixtures = fileURLToPath(new URL('../fixtures/child-ownership/', import.meta.url));
const guard = fileURLToPath(new URL('../processChildGuard.cjs', import.meta.url));
const platform = process.platform;
const executable = path.basename(process.execPath);

function copyFixtures() {
  const root = mkdtempSync(path.join(tmpdir(), 'punchlist child ownership '));
  cpSync(fixtures, root, { recursive: true });
  // These are source inputs to an external Node process, not executable Vitest helpers.
  for (const file of readdirSync(root)) {
    if (file.endsWith('.probe')) renameSync(path.join(root, file), path.join(root, file.slice(0, -6)));
  }
  return root;
}

function guardForWitness(root: string, name: string) {
  if (name !== 'P17a mutant inherited') return guard;
  const source = path.dirname(guard);
  for (const file of readdirSync(source)) {
    if (file.startsWith('processChildGuard') && file.endsWith('.cjs')) {
      cpSync(path.join(source, file), path.join(root, file));
    }
  }
  const launch = path.join(root, 'processChildGuardLaunch.cjs');
  const text = readFileSync(launch, 'utf8');
  const original = 'return stripGuardPreloads(args);';
  if (!text.includes(original)) throw new Error('Fork stripping mutant could not be applied');
  writeFileSync(launch, text.replace(original, 'return args;'));
  return path.join(root, path.basename(guard));
}

async function witness(name: string, mode: 'green' | 'baseline' = 'green') {
  const root = copyFixtures();
  const marker = path.join(root, 'marker');
  try {
    const preload = guardForWitness(root, name);
    const result = await runChild({
      name: 'runtime witness ' + name,
      file: process.execPath,
      args: [
        '-r', path.join(root, 'before.cjs'),
        ...(/^(P17 |P17a owned )/.test(name) ? ['-r', path.join(root, 'worker-control.cjs')] : []),
        ...(mode === 'green' && !name.startsWith('P17a control ') ? ['-r', preload] : []),
        path.join(root, 'main.cjs'), name, marker,
      ],
      options: { env: {
        ...process.env,
        PUNCHLIST_PROBE_ROOT: path.resolve('.'),
        PUNCHLIST_OWNERSHIP_PROBE: mode,
        PUNCHLIST_PROBE_GUARD: preload,
        PUNCHLIST_PROBE_FORK_CONTROL: String(name.startsWith('P17a control ')),
      } },
    });
    return { ...result, marker: existsSync(marker), output: result.stdout + result.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const aliases = [
  'P1 aliased builtin loader', 'P2 cast loader sync', 'P2 parenthesized receiver',
  'P3 unbound loader', 'P4 global.process', 'P5 destructured process', 'P5 global alias chain',
  'P5 nested computed destructure', 'P5 assignment destructure', 'P5 self alias', 'P6 reassigned process',
  'P8 named ESM', 'P8 default ESM', 'P8 namespace ESM', 'P8 alias ESM', 'P8 re-export',
  'P8 dynamic import', 'P8 CJS node spelling', 'P8 CJS short spelling',
  'P9 aliased createRequire', 'P9 bound createRequire', 'P9 reflected createRequire',
  'P9 module.require', 'P9 Module._load', 'P9 Module.prototype.require', 'P9 mainModule.require', 'P9 real require',
  'P10 ESM process', 'P10 CJS process', 'P10 bracket', 'P10 bound', 'P10 apply', 'P10 reflect',
  'P11 eval', 'P11 Function',
];
const wrappers = ['parenthesized', 'as', 'satisfies', 'assertion', 'non-null', 'instantiation', 'comma', 'await'];
const positions = ['callee', 'receiver', 'argument', 'alias'];
const wrapped = wrappers.flatMap((form) => positions.map((position) => 'P3 ' + form + ' ' + position));
const publicLaunches = [
  ['spawn', 'spawn'], ['fork', 'spawn'], ['execFile', 'spawn'], ['exec', 'spawn'], ['spawnSync', 'spawnSync'],
  ['execFileSync', 'spawnSync'], ['execSync', 'spawnSync'], ['promisified exec', 'spawn'],
  ['promisified execFile', 'spawn'], ['external proxy', 'spawn'], ['tinyexec', 'spawn'], ['tinyexec sync', 'spawnSync'],
];
const nativeLaunches = [
  ['P16 ChildProcess.prototype.spawn', 'spawn'],
  ['P16 native spawn', 'spawn'],
  ['P16 native spawnSync', 'spawnSync'],
  ['P16 captured spawn', 'spawn'],
];

async function rejectedLaunch(name: string, operation: string) {
  const result = await witness(name);
  expect(result.signal, result.output).toBeNull();
  expect(result.output).toContain('caught ERR_TEST_CHILD_OWNERSHIP');
  expect(result.output).toContain(operation);
  const shell = ['P2 cast loader sync', 'P12 exec', 'P12 execSync', 'P12 promisified exec'].includes(name);
  expect(result.output).toContain(shell ? (platform === 'win32' ? 'cmd.exe' : 'sh') : executable);
  expect(result.output).toContain('collection');
  expect(result.marker).toBe(false);
  // A denial the program caught still forces exit code 1, and the output names it with its stack (#95).
  expect(result.code).toBe(1);
  expect(result.output).toContain('Test child ownership violation forced exit code 1: Error');
}

test.each([
  ...aliases.map((name) => [name, name === 'P2 cast loader sync' ? 'spawnSync' : 'spawn']),
  ...wrapped.map((name) => [name, 'spawn']),
  ...['callee', 'receiver', 'alias'].map((position) => ['P3 optional ' + position, 'spawn']),
  ...publicLaunches.map(([name, operation]) => ['P12 ' + name, operation]),
  ...nativeLaunches,
])('%s reaches the %s sink', rejectedLaunch, processTimeout);

test('guard-off control permits the same raw spawn that the normal witness denies', async () => {
  const result = await witness('P12 spawn', 'baseline');
  expect(result.signal, result.output).toBeNull();
  expect(result.code, result.output).toBe(0);
  expect(result.marker, result.output).toBe(true);
}, processTimeout);

const signalDenials = [
  ['public PID', 'pidKill'], ['PID call', 'pidKill'], ['PID alias', 'pidKill'], ['native PID', 'pidKill'],
  ...(platform === 'win32' ? [] : [['group', 'pidKill']]),
  ['debug', 'debug'], ['debug alias', 'debug'],
];

test.each(signalDenials)('P13 rejects %s before delivery', async (name, operation) => {
  const result = await witness('P13 ' + name);
  expect(result.signal, result.output).toBeNull();
  expect(result.output).toContain('caught ERR_TEST_CHILD_OWNERSHIP');
  expect(result.output).toContain(operation);
  expect(result.output).toContain('2147483647');
  expect(result.output).not.toContain('delivery pid');
  expect(result.output).not.toContain('delivery debug');
  expect(result.code).not.toBe(0);
}, processTimeout);

test.each([
  ['zero', 'delivery pid 2147483647 0'],
  ['exact self', 'delivery pid self'],
  ['signal coercion', 'delivery pid 2147483647 0'],
  ['handle coercion', 'delivery handle 0'],
  ['PID coercion', 'delivery pid self'],
])('P13 preserves %s', async (name, delivery) => {
  const result = await witness('P13 ' + name);
  expect(result.signal, result.output).toBeNull();
  expect(result.code, result.output).toBe(0);
  expect(result.output).toContain(delivery);
  if (name.endsWith('coercion')) expect(result.output).toContain('coercions 1 result 0');
}, processTimeout);

test('P20 denies image replacement and preserves caught continuation', async () => {
  const result = await witness('P20 execve');
  expect(result.signal, result.output).toBeNull();
  if (platform === 'win32') {
    expect(result.output).toContain('execve absent');
    expect(result.code).toBe(0);
  } else {
    expect(result.output).toContain('caught ERR_TEST_CHILD_OWNERSHIP');
    expect(result.output).toContain('execve');
    expect(result.output).toContain(executable);
    expect(result.output).toContain('original image continued');
    expect(result.marker).toBe(false);
    expect(result.code).not.toBe(0);
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

type LeafReport = { code?: string; denial?: string; delivered?: boolean; fullAuthority?: boolean;
  preloads: string[]; unrelated: boolean };
type WorkerReport = { reports: (WorkerReport | LeafReport)[]; exit: number; errors: string[] };

function leafReport(report: WorkerReport): { parent: WorkerReport; leaf: LeafReport } {
  expect(report.reports).toHaveLength(1);
  const [value] = report.reports;
  if ('reports' in value) return leafReport(value);
  return { parent: report, leaf: value };
}

const workerCases = [
  'cjs default inherited 0 direct launch', 'esm default inherited 0 prototype launch',
  'url empty empty 0 staticPrototype signal', 'eval shared empty 0 instance launch',
  'cjs empty explicit 1 direct launch', 'esm empty empty 1 direct signal',
  'eval shared empty 1 direct launch', 'url shared inherited 1 direct signal',
];

test.each(workerCases)('P17 preserves messaging and denies the Worker case %s', async (variant) => {
  const result = await witness('P17 ' + variant);
  expect(result.signal, result.output).toBeNull();
  const message = result.stdout.split('\n').find((line) => line.startsWith('WORKER '));
  expect(message, result.output).toBeDefined();
  const report = JSON.parse(message!.slice('WORKER '.length)) as WorkerReport;
  const { parent, leaf } = leafReport(report);
  expect(leaf.unrelated).toBe(variant.split(' ')[2] !== 'empty');
  expect(leaf.code).toBe('ERR_TEST_CHILD_OWNERSHIP');
  expect(leaf.denial).toContain(variant.endsWith('signal') ? 'pidKill' : 'spawn');
  expect(leaf.fullAuthority).toBe(false);
  expect(leaf.preloads.filter((arg) => arg.endsWith('processChildGuardWorker.cjs'))).toHaveLength(1);
  expect(leaf.preloads.some((arg) => arg.endsWith('processChildGuard.cjs'))).toBe(false);
  expect(parent.exit).not.toBe(0);
  expect(result.marker).toBe(false);
}, processTimeout);

test('P17a raw parent fork denies at its own launch sink', async () => {
  const result = await witness('P17a raw parent');
  expect(result.signal, result.output).toBeNull();
  expect(result.output).toContain('caught ERR_TEST_CHILD_OWNERSHIP');
  expect(result.output).toContain('spawn');
  expect(result.output).not.toContain('FORK ');
  expect(result.marker).toBe(false);
  expect(result.code).not.toBe(0);
}, processTimeout);

test.each(['inherited', 'empty'])('P17a call-through control with %s execArgv', async (args) => {
  const result = await witness('P17a control ' + args);
  expect(result.signal, result.output).toBeNull();
  expect(result.code, result.output).toBe(0);
  expect(result.output).toContain('"flag":"--require","payload":"processChildGuard.cjs"');
  if (args === 'empty') {
    expect(result.output).toContain('"delivered":true');
    expect(result.output).toContain('fork exit 0 null');
    expect(result.marker).toBe(true);
    return;
  }
  expect(result.output).toContain('"code":"ERR_TEST_CHILD_OWNERSHIP"');
  expect(result.output).toContain('spawn');
  expect(result.output).not.toContain('fork exit 0');
  expect(result.marker).toBe(false);
}, processTimeout);

// Keep the separate owner controls opt-in.
if (process.env.PUNCHLIST_OWNERSHIP_OWNER_PROBES === '1') {
  test.each(['call', 'reflect', 'direct'])('P7 owner launch does not admit a second %s launch', async (form) => {
    const result = await witness('P7 ' + form);
    expect(result.signal, result.output).toBeNull();
    expect(result.output).toContain('owned launch completed');
    expect(result.output).toContain('caught ERR_TEST_CHILD_OWNERSHIP');
    expect(result.output).toContain('spawn');
    expect(result.marker).toBe(false);
    expect(result.code).toBe(1);
  }, processTimeout);

  test.each(['instance', 'prototype', 'native'])('P14 owner handle denies raw %s kill', async (form) => {
    const result = await witness('P14 ' + form);
    expect(result.signal, result.output).toBeNull();
    expect(result.output).toContain('owned cleanup completed');
    expect(result.output).toContain('caught ERR_TEST_CHILD_OWNERSHIP');
    expect(result.output).toContain('handleKill');
    expect(result.code).toBe(1);
  }, processTimeout);
}

if (process.env.PUNCHLIST_OWNERSHIP_LADDER_PROBES === '1') {
  registerLadderProbes(fixtures, guard);

  test.each(['inherited', 'empty'])('P17a owned fork strips only guard preloads (%s)', async (args) => {
    const result = await witness('P17a owned ' + args);
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('original fork handle');
    expect(result.output).toContain('"flag":"--require","payload":"processChildGuard.cjs"');
    expect(result.output).toContain('"delivered":true');
    expect(result.output).toContain('"unrelated":' + (args === 'inherited'));
    expect(result.marker).toBe(true);
  }, processTimeout);

  test('P17a stripping mutant admits the fork but guards its descendant', async () => {
    const result = await witness('P17a mutant inherited');
    expect(result.output).toContain('original fork handle');
    expect(result.output).toContain('"code":"ERR_TEST_CHILD_OWNERSHIP"');
    expect(result.output).toContain('denied spawn');
    expect(result.output).toContain('fork exit 1 null');
    expect(result.marker).toBe(false);
  }, processTimeout);

  test('P17a plain fork labels the denial by operation', async () => {
    const result = await witness('P17a raw parent');
    expect(result.output).toMatch(/ERR_TEST_CHILD_OWNERSHIP.*denied fork/);
    expect(result.marker).toBe(false);
    expect(result.code).toBe(1);
  }, processTimeout);
}

test('Vite probe does not admit neighboring raw executables or shells', async () => {
  const probe = fileURLToPath(new URL('../setup/viteNetUseGuardProbe.cjs', import.meta.url));
  const result = await runChild({
    name: 'Vite probe guard witness',
    file: process.execPath,
    args: ['--require', guard, probe],
  });
  expect(result.code, result.stderr).toBe(1);
  expect(result.stdout, result.stderr).toBe('Vite probe routed, neighboring raw launches denied\n');
}, processTimeout);

test('native tool owner passes stdin through and retains callback output and exit diagnostics', async () => {
  const result = await nodeTool(
    "process.stdin.on('data', (data) => process.stdout.write(data)); " +
    "process.stdin.on('end', () => { console.error('tool fault'); process.exitCode = 7; });",
    { timeout: 5_000 },
    (child) => child.stdin?.end('input text'),
  );
  expect(result).toMatchObject({
    error: { code: 7, killed: false, signal: null },
    stdout: 'input text',
    stderr: 'tool fault\n',
  });
}, processTimeout);

test('native tool owner uses the same handle for abort delivery and keeps Node’s abort reason', async () => {
  const controller = new AbortController();
  const reason = new Error('test cancelled');
  const result = await nodeTool(
    'setInterval(() => {}, 1000)',
    { signal: controller.signal },
    (child) => child.once('spawn', () => controller.abort(reason)),
  );
  expect(result.error).toMatchObject({ code: 'ABORT_ERR', cause: reason });
}, processTimeout);

test('native tool owner preserves the native output cap', async () => {
  const result = await nodeTool("process.stdout.write('too long')", { maxBuffer: 3 });
  expect(result).toMatchObject({ error: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, stdout: 'too' });
}, processTimeout);

test('native tool owner preserves separate sync stdout and stderr on failure', () => {
  expect(() => forwardOwnedExecFileSync(process.execPath, [
    '-e', "console.log('output'); console.error('diagnostic'); process.exitCode = 6",
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 })).toThrow(expect.objectContaining({
    status: 6, stdout: 'output\n', stderr: 'diagnostic\n',
  }));
}, processTimeout);

function nodeTool(
  script: string, options: Parameters<ToolExecFile>[2], attached?: (child: ChildProcess) => void,
) {
  return new Promise<{ error: unknown; stdout: string; stderr: string }>((resolve) => {
    const child = forwardOwnedExecFile(process.execPath, ['-e', script], options, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr });
    });
    attached?.(child);
  });
}

test('stopping only the caller does not stop its separately owned host', async () => {
  const hostStopped = new Error('the host must survive the caller');
  const tree = vi.spyOn(group, 'captureOwnedGroup').mockReturnValue(() => hostStopped);
  try {
    const caller = startCli({ home: 'unused' }, '-e', {}, 'setInterval(() => {}, 1000)', '--');
    await expect(killCli(caller)).resolves.toBeUndefined();
    expect((await caller.exited).signal).toBe('SIGKILL');
  } finally {
    tree.mockRestore();
  }
}, processTimeout);
