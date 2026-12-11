// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { scanChildOwnership } from './testChildOwnershipScan';

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [file] : [];
  });
}

it('routes test subprocess launches through the child owner', () => {
  const root = path.resolve(__dirname, '../..');
  const problems = sources(path.join(root, 'tests')).flatMap((file) => {
    const relative = path.relative(root, file).split(path.sep).join('/');
    return scanChildOwnership(relative, fs.readFileSync(file, 'utf8')).map((problem) => `${relative}: ${problem}`);
  });
  expect(problems.sort()).toEqual([]);
}, processTimeout);

it.each([
  "import { execFile as exec } from 'node:child_process'; promisify(exec);",
  "const { spawn } = require('child_process');",
  "await import('node:child_process');",
  "const builtin = 'child_process'; await import(builtin);",
  "export { execa } from 'execa';",
  "require('tinyexec/subpath');",
  "const load = createRequire(import.meta.url); load(name);",
  "process.getBuiltinModule('child_process');",
  "import { killTree as kill } from '../../src/backend/officeProcess'; kill(23);",
  "process.kill(23, 'SIGKILL');",
])('rejects an unmanaged launch bypass %s', (fixture) => {
  expect(scanChildOwnership('tests/new.test.ts', fixture)).not.toEqual([]);
});

it.each([
  "global.process.getBuiltinModule('node:child_process').spawn(process.execPath, ['-e', '']);",
  "const { process: nodeProcess } = globalThis; " +
    "nodeProcess.getBuiltinModule('node:child_process').spawn(process.execPath, ['-e', '']);",
  "const root = global; const alias = root; alias['process'].getBuiltinModule('node:child_process');",
  "const root = self; const { ['process']: proc } = root; const later = proc; " +
    "later['getBuiltinModule']('node:child_process');",
  "const root = globalThis['global']; const { globalThis: alias } = root; " +
    "alias['process'].getBuiltinModule('node:child_process');",
  "const { globalThis: { ['process']: proc } } = global; proc.getBuiltinModule('node:child_process');",
  "let proc; ({ process: proc } = globalThis); const later = proc; later.getBuiltinModule('node:child_process');",
  "const key = 'process'; const { [key]: proc } = self; proc.getBuiltinModule('node:child_process');",
  "const root = self; root[`process`].getBuiltinModule('node:child_process');",
])('resolves the process binding in %s', (source) => {
  const problems = scanChildOwnership('tests/new.test.ts', source);
  expect(problems).toContain('forbidden process#getBuiltinModule: node:child_process');
});

const wrapperForms = [
  ['ParenthesizedExpression', (value: string) => `(${value})`],
  ['TSAsExpression', (value: string) => `(${value} as any)`],
  ['TSSatisfiesExpression', (value: string) => `(${value} satisfies any)`],
  ['TSTypeAssertion', (value: string) => `(<any>${value})`],
  ['TSNonNullExpression', (value: string) => `${value}!`],
  ['TSInstantiationExpression', (value: string) => `(${value}<any>)`],
  ['SequenceExpression', (value: string) => `(0, ${value})`],
  ['AwaitExpression', (value: string) => `(await ${value})`],
] as const;

describe.each(wrapperForms)('%s ownership resolution', (_kind, wrap) => {
  it.each([
    ['callee', `${wrap('process.getBuiltinModule')}('child_process')`, 'process#getBuiltinModule'],
    ['receiver', `${wrap('process')}.getBuiltinModule('child_process')`, 'process#getBuiltinModule'],
    ['argument', `require(${wrap("'child_process'")})`, 'require'],
    ['alias initializer', `const load = ${wrap('process.getBuiltinModule')}; load('child_process')`,
      'process#getBuiltinModule'],
  ])('resolves the wrapped %s', (_position, source, loader) => {
    const problem = loader === 'require' ? 'require: <unbound>' : 'forbidden process#getBuiltinModule: child_process';
    expect(scanChildOwnership('tests/new.test.ts', source)).toContain(problem);
  });
});

it.each([
  ["(process?.getBuiltinModule)('child_process')", 'forbidden process#getBuiltinModule: child_process'],
  ["(globalThis?.process).getBuiltinModule('child_process')", 'forbidden process#getBuiltinModule: child_process'],
  ["require(path?.resolve('./helper.cjs'))", "non-literal require: <unbound>: path?.resolve('./helper.cjs')"],
  ["const load = process?.getBuiltinModule; load('child_process')",
    'forbidden process#getBuiltinModule: child_process'],
  ["(process as any).getBuiltinModule('node:child_process').execSync('x')",
    'forbidden process#getBuiltinModule: node:child_process'],
  ["(process).getBuiltinModule('child_process').spawn('x')", 'forbidden process#getBuiltinModule: child_process'],
  ["const l = (process as any).getBuiltinModule; l('child_process').spawn('x')",
    'forbidden process#getBuiltinModule: child_process'],
  ["(process as any).kill(23, 'SIGKILL')", "PID signal: (process as any).kill(23, 'SIGKILL')"],
])('reports the ownership violation in %s', (source, problem) => {
  expect(scanChildOwnership('tests/new.test.ts', source)).toContain(problem);
});

it.each([
  "process.binding('fs')",
  "const proc = process; const { mainModule } = proc; void mainModule",
  "process.mainModule",
  "import Module from 'node:module'; Module._load('fs')",
  "import { Module as NodeModule } from 'node:module'; NodeModule.prototype.require",
  "import * as nodeModule from 'node:module'; nodeModule.Module._load('fs')",
  "globalThis.require('fs')",
])('rejects the restricted access or load in %s', (source) => {
  expect(scanChildOwnership('tests/new.test.ts', source)).toEqual(expect.arrayContaining([
    expect.stringContaining('forbidden reference:'),
  ]));
});

it('bans cross-spawn', () => {
  expect(scanChildOwnership('tests/new.test.ts', "import spawn from 'cross-spawn'")).toContain(
    'banned module: cross-spawn',
  );
});

it('rejects an unproven module name inside a fixture script', () => {
  const source = `eval("require('child_' + 'process')")`;
  expect(scanChildOwnership('tests/new.test.ts', source)).toContain('unproven require: <unbound>');
});

it.each([
  `const proc = process;
const load = proc.getBuiltinModule;
const cp = load.call(proc, 'node:child_process');
const unmanaged = cp?.spawn(process.execPath, ['-e', '']);
void unmanaged;`,
  "const proc = process; const load = proc.getBuiltinModule; load.apply(proc, ['node:fs']);",
  "const proc = process; const load = proc.getBuiltinModule; Reflect.apply(load, proc, [specifier]);",
  "const load = createRequire(import.meta.url); Reflect.apply(load, undefined, [specifier]);",
  "const load = require; load[method](undefined, specifier);",
])('rejects an unresolved loader invocation %s', (fixture) => {
  expect(scanChildOwnership('tests/new.test.ts', fixture)).toEqual(expect.arrayContaining([
    expect.stringContaining('unproven loader reference:'),
  ]));
});

const readTest = (file: string) => fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');

it('rejects a real converter launch when the production spy does not register the original handle', () => {
  const file = 'tests/backend/convertWait.test.ts';
  const source = readTest(file).replaceAll(/^ +reapAtTestEnd\(.*\);\n/gm, '');
  expect(scanChildOwnership(file, source)).toEqual(expect.arrayContaining([
    'unowned production launch: actual.spawn(file): child',
    'unowned production launch: actual.spawn(process.execPath): child',
  ]));
});

it('keeps the guard verdict when fixture declarations and script lines move', () => {
  const file = 'tests/host/processChildTree.test.ts';
  const source = readTest(file);
  expect(scanChildOwnership(file, source)).toEqual([]);
  const shifted = '\n' + source.replace('const launcher = `', 'const launcher = `\n');
  expect(scanChildOwnership(file, shifted)).toEqual([]);
});

it('rejects an unlisted fixture with the same launch code as a listed fixture', () => {
  const file = 'tests/host/processChildTree.test.ts';
  const source = readTest(file).replace('const launcher = `', 'const unlistedLauncher = `');
  expect(scanChildOwnership(file, source)).toEqual(expect.arrayContaining([
    expect.stringContaining('raw call:'),
    expect.stringContaining('require:'),
  ]));
});

it('rejects a bare child_process load in an otherwise listed fixture', () => {
  const file = 'tests/host/processChildTree.test.ts';
  const source = readTest(file).replace("require('node:child_process')", "require('child_process')");
  expect(scanChildOwnership(file, source)).toEqual(expect.arrayContaining([
    expect.stringContaining('require:'),
  ]));
});

it('rejects a second raw launch in a synchronous-leaf file', () => {
  const file = 'tests/scripts/officeCheck.test.ts';
  const mutated = readTest(file) + "\nimport { fork as launch } from 'child_process'; launch('fixture.cjs');";
  expect(scanChildOwnership(file, mutated)).toEqual(expect.arrayContaining([
    expect.stringContaining('import: fork as launch'),
    expect.stringContaining('raw call: launch'),
  ]));
});

it.each(['0', 'Infinity', 'missing', '1.5', '750, ...override', '750, timeout: 0'])(
  'rejects an allowlisted sync call with an unprovable timeout %s', (timeout) => {
    const file = 'tests/scripts/officeCheck.test.ts';
    const mutated = readTest(file).replace('timeout: 5_000', `timeout: ${timeout}`);
    expect(scanChildOwnership(file, mutated)).toEqual(expect.arrayContaining([
      expect.stringContaining('unbounded sync call'),
    ]));
  },
);

it('rejects a bare builtin even when a path import was approved at the exact binding', () => {
  const file = 'tests/app/commandList.test.ts';
  const mutated = readTest(file).replace(
    'const module = await import(path.resolve(file));',
    "const builtin = 'child_process'; const module = await import(builtin);",
  );
  expect(scanChildOwnership(file, mutated)).toContain('unproven import: module');
});

it('rejects a second blind PID signal in a fault-injection fixture', () => {
  const file = 'tests/host/hostWork.test.ts';
  const mutated = readTest(file) + "\nconst proc = process; const kill = proc.kill; kill(123, 'SIGKILL');";
  expect(scanChildOwnership(file, mutated)).toEqual(expect.arrayContaining([
    expect.stringContaining("PID signal: kill(123, 'SIGKILL')"),
  ]));
});

it.each([
  "import { createRequire as loader } from 'node:module'; const load = loader(import.meta.url); load('fs');",
  "import processAlias from 'node:process'; const { getBuiltinModule: get } = processAlias; get('fs');",
  "import * as cp from 'node:child_process'; const launch = cp['spawn']; launch('node');",
  "import { killTree as stop } from '../../src/backend/officeProcess'; stop(123);",
  "import { execa } from 'execa/node';",
  "export * from 'tinyexec';",
  "spawn('node', ['-e', `require(${JSON.stringify('child_process')})`]);",
])('rejects module and binding bypass %s', (fixture) => {
  expect(scanChildOwnership('tests/new.test.ts', fixture)).not.toEqual([]);
});

it.each([
  "function scoped(global: { process: Worker }) { global.process.getBuiltinModule('fs'); }",
  "const local = { process: worker }; const { process: proc } = local; proc.getBuiltinModule('fs');",
  "import { Worker } from 'node:worker_threads'; new Worker('worker');",
  "const harmless = 'node:child_process'; expect(harmless).toBeTruthy();",
  "const load = require; const fs = load('node:fs');",
  "const load = (0, (require satisfies any)); const fs = load(('node:fs' as const));",
  "const load = createRequire(import.meta.url); const helper = load('./helper.cjs');",
])('does not confuse permitted code with a launch bypass %s', (fixture) => {
  expect(scanChildOwnership('tests/allowed.test.ts', fixture)).toEqual([]);
});

it.each([
  'tests/processChild.ts',
  'tests/app/commandList.test.ts',
  'tests/scripts/officeCheck.test.ts',
  'tests/backend/convertWait.test.ts',
  'tests/host/hostConnect.test.ts',
])('accepts only the existing owner, bounded leaf, mock and production-spy bindings in %s', (file) => {
  expect(scanChildOwnership(file, '\n' + readTest(file))).toEqual([]);
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
