import { processDeadlines } from '../setup/processDeadlines';
import { startChild } from '../processChild';
import {
  closeSync, cpSync, existsSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { expect, test, TestRunner, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { deadlineCredits } from '../setup/deadlineRunner';
import { writeVitestProjectFixture } from './vitestProjectFixture';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

async function runShard(root: string, gate: string, isolated: boolean, { override = true, forceColor = false } = {}) {
  expect(TestRunner.getCurrentTest()?.timeout).toBe(processTimeout);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')));
  env.PUNCHLIST_GATE_DIR = gate;
  env.PUNCHLIST_EXCLUDE_TESTS = '';
  if (forceColor) {
    delete env.NO_COLOR;
    env.FORCE_COLOR = '1';
  }
  const logPath = path.join(gate, 'child.log');
  const config = override ? path.resolve('vitest.config.ts') : entryProjectConfig(root);
  const log = openSync(logPath, 'w');
  const child = (() => {
    try {
      return startChild({
        name: 'the deadline shard to exit',
        file: process.execPath,
        args: [
          'node_modules/vitest/vitest.mjs', 'run', '--config', config,
          '--project=parallel', '--shard=1/1',
          ...(override ? ['--testTimeout=4999'] : []), '--maxWorkers=1', ...(isolated ? [] : ['--no-isolate']),
        ],
        options: { cwd: root, env, stdio: ['ignore', log, log] },
      });
    } finally {
      closeSync(log);
    }
  })();
  const { code: status, signal } = await child.result;
  const output = readFileSync(logPath, 'utf8');
  expect(signal, output).toBeNull();
  return { status, output };
}

function entryProjectConfig(root: string) {
  const config = path.join(root, 'entry.config.ts');
  writeFileSync(config, `
    import real from ${JSON.stringify(path.resolve('vitest.config.ts').split(path.sep).join('/'))};
    const [parallel] = real.test.projects;
    export default { ...real, test: { ...real.test, projects: [
      { ...parallel, test: { ...parallel.test, testTimeout: 5_000, hookTimeout: 5_000 } },
    ] } };
  `);
  return config;
}

function writeHookCases(folder: string) {
  writeFileSync(path.join(folder, 'around.test.ts'), `
    import { aroundAll as wrapSuite, aroundEach as wrapTest, test } from 'vitest';
    wrapSuite(async (run) => run(), 33_000);
    wrapTest(async (run) => run(), 44_000);
    test('padded around hooks', () => {});
  `);
  writeFileSync(path.join(folder, 'teardown.test.ts'), `
    import { afterAll as finish, afterEach, describe, test } from 'vitest';
    finish(() => console.log('PADDED AFTER ALL RAN'), 33_000);
    describe('nested teardown', () => {
      const teardown = afterEach;
      teardown(() => console.log('PADDED AFTER EACH RAN'), { valueOf: () => 44_000 }.valueOf());
      test('teardown metadata probe', () => console.log('PADDED TEARDOWN BODY RAN'));
    });
  `);
}

function writeCases(folder: string) {
  writeFileSync(path.join(folder, 'bad.test.ts'), "import '../fixtures/deadline-gate/shapes';");
  writeFileSync(path.join(folder, 'late.test.ts'), `
    import { describe, test, vi } from 'vitest';
    describe('late', () => {
      vi.setConfig({ testTimeout: 60_000 });
      test('not file scope', () => {});
    });
  `);
  writeFileSync(path.join(folder, 'reset.test.ts'), `
    import { test, vi } from 'vitest';
    vi.setConfig({ testTimeout: 60_000 });
    test('temporary reset', () => {});
    vi.resetConfig();
    vi.setConfig({ testTimeout: 9_000 });
    test('invalid file override', () => {});
  `);
  writeFileSync(path.join(folder, 'padded.test.ts'), `
    import { beforeAll, test, vi } from 'vitest';
    vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
    beforeAll(() => {});
    test('unauthorized file scope', () => { console.log('PADDED BODY RAN'); });
  `);
  writeFileSync(path.join(folder, 'checkReadability.test.ts'), `
    import { test, vi } from 'vitest';
    vi.setConfig({ testTimeout: 60_001 });
    test('listed file with the wrong budget', () => { console.log('WRONG BUDGET BODY RAN'); });
  `);
  writeFileSync(path.join(folder, 'officeCheck.test.ts'), `
    import { test, vi } from 'vitest';
    const configure = vi.setConfig;
    configure({ testTimeout: 60_000 });
    test('listed literal', () => { console.log('LISTED LITERAL BODY RAN'); });
  `);
  writeFileSync(path.join(folder, 'deadlineRunner.test.ts'), `
    import { afterAll, beforeAll, expect, test, vi } from 'vitest';
    import { processTimeout } from '../deadlines';
    import { processDeadlines } from '../setup/processDeadlines';
    vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
    beforeAll(() => {});
    afterAll(() => console.log('GOOD TEARDOWN RAN'));
    test('good sibling', ({ task }) => {
      expect(task.timeout).toBe(processTimeout);
      console.log('GOOD SIBLING RAN');
    });
  `);
  writeFileSync(path.join(folder, 'vitestExclude.test.ts'), `
    import { describe, expect, test, vi } from 'vitest';
    import { processTimeout } from '../deadlines';
    import { processDeadlines } from '../setup/processDeadlines';
    describe('mixed file', () => {
      test('CLI baseline', ({ task }) => { expect(task.timeout).toBe(4_999); });
      test('keeps its explicit process deadline', ({ task }) => {
        expect(task.timeout).toBe(processTimeout);
      }, processTimeout);
    });
    vi.setConfig(processDeadlines('testTimeout'));
    export const keepDefaultDeadlines = true;
  `);
}

function expectRegistrationOrder(output: string) {
  const names = [
    'alias', 'destructured', 'imported options', 'object alias', 'computed key', 'array each 1', 'array each 2',
    'tagged each 1', 'tagged each 2', 'as const', 'helper', 'nested inherited', 'extended',
    'concurrent', 'skipped', 'fails padded',
  ];
  let previous = -1;
  for (const name of names) {
    const found = output.indexOf(`> ${name}: test timeout`);
    expect(found, name).toBeGreaterThan(previous);
    previous = found;
  }
}

test.each([true, false])('the real shard rejects padded deadlines (isolation: %s)', async (isolated) => {
  mkdirSync('out/gate', { recursive: true });
  const root = mkdtempSync(path.resolve('out/gate/deadline-probe-'));
  try {
    writeVitestProjectFixture(root, process.cwd(), []);
    const folder = path.join(root, 'tests/scripts');
    mkdirSync(folder, { recursive: true });
    cpSync('tests/fixtures/deadline-gate', path.join(root, 'tests/fixtures/deadline-gate'), { recursive: true });
    writeCases(folder);
    writeHookCases(folder);
    const gate = path.join(root, 'out/gate/probe');
    mkdirSync(gate, { recursive: true });
    const { status, output } = await runShard(root, gate, isolated);
    expect(output).toContain('GOOD SIBLING RAN');
    expect(output).toContain('GOOD TEARDOWN RAN');
    expect(output).toContain('aroundAll #1: hook timeout 33000 ms');
    expect(output).toContain('aroundEach #1: hook timeout 44000 ms');
    expect(output).toContain('afterAll #1: hook timeout 33000 ms');
    expect(output).toContain('nested teardown > afterEach #1: hook timeout 44000 ms');
    expect(output).not.toContain('PADDED AFTER ALL RAN');
    expect(output).not.toContain('PADDED AFTER EACH RAN');
    expect(output).not.toContain('PADDED TEARDOWN BODY RAN');
    expect(output).toContain('officeCheck.test.ts: unauthorized file-scope testTimeout 60000 ms');
    expect(output).not.toContain('LISTED LITERAL BODY RAN');
    expect(output).not.toContain('PADDED BODY RAN');
    expect(output).not.toContain('WRONG BUDGET BODY RAN');
    expect(output).toContain('checkReadability.test.ts: unauthorized file-scope testTimeout 60001 ms');
    expect(output).toContain('padded.test.ts: unauthorized file-scope testTimeout 60000 ms');
    expect(output).toContain('padded.test.ts: unauthorized file-scope hookTimeout 60000 ms');
    expect(output).toContain('unauthorized file scope: test timeout 60000 ms');
    expect(output).not.toContain('REJECTED BODY RAN');
    expect(output).not.toContain('REJECTED HOOK RAN');
    expect(status).toBe(1);
    expect(output).toContain('not file scope: test timeout 60000 ms');
    expect(output).toContain('temporary reset: test timeout 60000 ms');
    expect(output).toContain('invalid file override: test timeout 9000 ms');
    expect(output).toContain('short override: test timeout 1000 ms');
    expect(output).toContain('disabled override: test timeout 0 ms');
    expect(output).toContain('beforeAll #1: hook timeout 31000 ms');
    expect(output).toContain('afterAll #1: hook timeout 32000 ms');
    expect(output).toContain('beforeEach #1: hook timeout 33000 ms');
    expect(output).toContain('afterEach #2: hook timeout 35000 ms');
    expect(output).toContain('suite hooks > afterEach #1: hook timeout 36000 ms');
    expect(output).toContain('suite hooks > beforeAll #1: hook timeout 37000 ms');
    expect(output).toContain('suite hooks > beforeEach #1: hook timeout 38000 ms');
    expect(output).not.toContain('restored: test timeout');
    expect(output).not.toContain('expected 60000 to be 4999');
    expectRegistrationOrder(output);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, processTimeout);

test('held credits are exact and reset for each file collection', () => {
  const name = 'tests/app/decisions.test.ts';
  const credit = deadlineCredits(name);
  expect(credit('beforeAll', 60_000)).toBe(false);
  expect(credit('test', 60_001)).toBe(false);
  expect(deadlineCredits('tests/backend/decisions.test.ts')('test', 60_000)).toBe(false);
  expect(credit('test', 60_000)).toBe(true);
  expect(credit('test', 60_000)).toBe(false);
  expect(deadlineCredits(name)('test', 60_000)).toBe(true);
  const processCredit = deadlineCredits('tests/backend/ai.test.ts');
  expect(processCredit('test', processTimeout + 1)).toBe(false);
  expect(processCredit('test', processTimeout)).toBe(true);
});

test.each([true, false])('launch entry and admission through colored Vitest (isolation: %s)', async (isolated) => {
  mkdirSync('out/gate', { recursive: true });
  const root = mkdtempSync(path.resolve('out/gate/process-entry-'));
  try {
    writeVitestProjectFixture(root, process.cwd(), []);
    const tests = path.join(root, 'tests');
    const folder = path.join(tests, 'scripts');
    mkdirSync(folder, { recursive: true });
    cpSync('tests/fixtures/deadline-gate', path.join(tests, 'fixtures/deadline-gate'), { recursive: true });
    symlinkSync(path.resolve('src'), path.join(root, 'src'), 'junction');
    const ownerFiles = [
      'processChild.ts', 'processChildLadder.ts', 'processChildOutput.ts', 'processChildGuardGroup.ts',
    ];
    for (const file of ownerFiles) {
      cpSync(path.join('tests', file), path.join(tests, file));
    }
    writeFileSync(path.join(folder, 'deadlineRunner.test.ts'), "import '../fixtures/deadline-gate/process-entry';");
    writeFileSync(path.join(folder, 'default.test.ts'), "import '../fixtures/deadline-gate/default-entry';");
    writeFileSync(path.join(folder, 'vitestExclude.test.ts'), "import '../fixtures/deadline-gate/forgotten-child';");
    const host = path.join(tests, 'host');
    mkdirSync(host);
    writeFileSync(path.join(host, 'cliProofDraftInterrupted.test.ts'), `
      import { expect, test, vi } from 'vitest';
      import { processDeadlines } from '../setup/processDeadlines';
      import { admitChild } from '../processChildLadder';
      import { currentProcessEntry } from '../setup/processLaunchContext';
      vi.setConfig(processDeadlines('testTimeout'));
      test('a measured credit authorizes its exact process budget', () => {
        const entry = currentProcessEntry();
        expect(entry?.timeout).toBe(240_000);
        expect(admitChild('credited launch').outerBy).toBe(entry?.outerBy);
      }, 240_000);
    `);
    const gate = path.join(root, 'out/gate/probe');
    mkdirSync(gate, { recursive: true });
    const { status, output } = await runShard(root, gate, isolated, { override: false, forceColor: true });
    const sentinels = ['default-hook-sentinel', 'default-body-sentinel'];
    expect(sentinels.filter((file) => existsSync(path.join(root, file))), 'unauthorized child launched').toEqual([]);
    expect(status, output).toBe(1);
    expect(output).toContain("expected 'original ready assertion' to be 'intentional failure'");
    expect(stripVTControlCharacters(output), output).toMatch(/Test Files\s+1 failed \| 3 passed \(4\)/);
    expect(existsSync(path.join(root, 'admission-confirmed')), output).toBe(true);
    expect(existsSync(path.join(root, 'watchdog-confirmed')), output).toBe(true);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}, processTimeout);
