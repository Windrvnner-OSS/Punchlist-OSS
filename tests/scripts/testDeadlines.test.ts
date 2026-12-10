// @vitest-environment node
// A longer timeout that pads the whole suite hides a regression (docs/review-prompt.md): the suite keeps vitest's own
// deadlines, and a test that needs longer passes its own, as `processTimeout` does for real-disk tests.
import { expect, it } from 'vitest';
import config from '../../vitest.config';
import { staticCommands } from './staticSteps';
import { deadlineViolations, testDeadlineSites } from '../../scripts/test-deadline-sites.mjs';

it('leaves the suite on vitest\'s default test deadline', () => {
  expect(config.test?.testTimeout).toBeUndefined();
});

it('leaves the suite on vitest\'s default hook deadline', () => {
  expect(config.test?.hookTimeout).toBeUndefined();
});

it('finds padded deadlines in nested and parameterized Vitest declarations and config', () => {
  const source = [
    'import { processTimeout } from "../deadlines";',
    'vi.setConfig({ testTimeout: 120_000, hookTimeout: processTimeout });',
    'defineConfig({ test: { hookTimeout: 60_000 } });',
    'describe("inner", () => {',
    '  it.each([1, 2])("runs %i", { timeout: 25_000 }, () => {});',
    '  test.concurrent("process", () => {}, processTimeout);',
    '  test("memory", () => {}, 5000);',
    '  test("ordinary", () => { const fixtureSize = 60_000; });',
    '  test("padded", () => {}, processTimeout*2);',
    '  afterEach(() => {}, 10_000);',
    '});',
  ].join('\n');
  expect(testDeadlineSites('tests/app/sample.test.ts', source)).toEqual([
    { line: 2, expression: '120_000', allowed: false },
    { line: 2, expression: 'processTimeout', allowed: true },
    { line: 3, expression: '60_000', allowed: false },
    { line: 5, expression: '25_000', allowed: false },
    { line: 6, expression: 'processTimeout', allowed: true },
    { line: 7, expression: '5000', allowed: true },
    { line: 9, expression: 'processTimeout*2', allowed: false },
    { line: 10, expression: '10_000', allowed: false },
  ]);
});

it('checks explicit deadlines even when a test uses a named callback or a Vitest alias', () => {
  const source = [
    'import { test as prove, beforeAll as setup } from "vitest";',
    'prove("legacy signature", run, 30_000);',
    'prove("options signature", { timeout: 40_000 }, run);',
    'setup(prepare, 60_000);',
  ].join('\n');
  expect(testDeadlineSites('aliases.test.ts', source)).toEqual([
    { line: 2, expression: '30_000', allowed: false },
    { line: 3, expression: '40_000', allowed: false },
    { line: 4, expression: '60_000', allowed: false },
  ]);
});

it('checks deadlines through destructured Vitest declarations and modifiers', () => {
  const source = [
    'import * as vitest from "vitest";',
    'const { test: it2, vi: { setConfig } } = vitest;',
    'const { skipIf } = it2;',
    'it2("alias", () => {}, 30_000);',
    'skipIf(false)("conditional", { timeout: 40_000 }, () => {});',
    'setConfig({ testTimeout: 50_000 });',
    'function unrelated({ test: it2 }) { it2("not Vitest", () => {}, 60_000); }',
  ].join('\n');
  expect(testDeadlineSites('destructured.test.ts', source)).toEqual([
    { line: 4, expression: '30_000', allowed: false },
    { line: 5, expression: '40_000', allowed: false },
    { line: 6, expression: '50_000', allowed: false },
  ]);
});

it('checks deadlines supplied by imported test options', () => {
  const source = [
    'import { options } from "./options";',
    'test("imported options", options, () => {});',
  ].join('\n');
  const modules = new Map([
    ['tests/options.ts', 'export { budget as options } from "./budgets";'],
    ['tests/budgets.ts', 'export const budget = { timeout: 120_000 };'],
  ]);
  expect(testDeadlineSites('tests/sample.test.ts', source, (file: string) => modules.get(file))).toEqual([
    { line: 1, file: 'tests/budgets.ts', expression: '120_000', allowed: false },
  ]);
});

it('rejects suite timeouts inherited by every test in the suite', () => {
  const source = 'describe("group", { timeout: 30_000 }, () => test("example", () => {}));';
  expect(testDeadlineSites('suite.test.ts', source)).toEqual([
    { line: 1, expression: '30_000', allowed: false },
  ]);
});

it('checks Vitest namespaces, aliased configuration, named options and local timeout lookalikes', () => {
  const source = [
    'import * as vitest from "vitest";',
    'import { vi as mock } from "vitest";',
    'vitest.test("namespace", () => {}, 60_000);',
    'mock.setConfig({ testTimeout: 60_000 });',
    'const options = { timeout: 60_000 };',
    'vitest.it("named options", options, () => {});',
    'const processTimeout = 60_000;',
    'vitest.it("lookalike", () => {}, processTimeout);',
  ].join('\n');
  expect(testDeadlineSites('qualified.test.ts', source)).toEqual([
    { line: 3, expression: '60_000', allowed: false },
    { line: 4, expression: '60_000', allowed: false },
    { line: 5, expression: '60_000', allowed: false },
    { line: 8, expression: 'processTimeout', allowed: false },
  ]);
});

it('rejects a deadline imported from another file with the same helper name', () => {
  const source = 'import { processTimeout } from "./deadlines"; test("example", () => {}, processTimeout);';
  expect(testDeadlineSites('tests/app/sample.test.ts', source)).toEqual([
    { line: 1, expression: 'processTimeout', allowed: false },
  ]);
});

it('runs the deadline check in the static gate', () => {
  expect(staticCommands()).toContain('node scripts/test-deadline-sites.mjs');
});

const slices = [0, 1, 2, 3];
it.each(slices)('has no unapproved deadlines in test-tree slice %i', (slice) => {
  expect(deadlineViolations(slice, slices.length)).toEqual([]);
});

it('rejects zero because Vitest interprets it as disabling the deadline', () => {
  const source = 'test("unbounded", () => {}, 0); beforeAll(() => {}, 0);';
  expect(testDeadlineSites('zero.test.ts', source)).toEqual([
    { line: 1, expression: '0', allowed: false },
    { line: 1, expression: '0', allowed: false },
  ]);
});

it('rejects even a shared process budget in repository-wide configuration', () => {
  const source = [
    'import { processTimeout } from "./tests/deadlines";',
    'export default defineConfig({ test: { projects: [{ test: { testTimeout: processTimeout } }] } });',
  ].join('\n');
  expect(testDeadlineSites('vitest.config.ts', source)).toEqual([
    { line: 2, expression: 'processTimeout', allowed: false },
  ]);
});

it('finds deadlines through conditional and parameterized declaration aliases', () => {
  const source = [
    "const office = test.skipIf(true); office('x', fn, processTimeout*4)",
    'const run = test.runIf(true); const alias = run; alias("conditional", fn, 20_000);',
    'const cases = it.each([1]); cases("parameterized", fn, 30_000);',
    'const unrelated = () => {}; unrelated("not a test", fn, 40_000);',
  ].join('\n');
  expect(testDeadlineSites('tests/sample.test.ts', source)).toEqual([
    { line: 1, expression: 'processTimeout*4', allowed: false },
    { line: 2, expression: '20_000', allowed: false },
    { line: 3, expression: '30_000', allowed: false },
  ]);
});

it('follows renamed and star re-exports of a Vitest declaration alias', () => {
  const modules = new Map([
    ['tests/barrel.ts', 'export * from "./bridge"; export { default } from "./helpers";'],
    ['tests/bridge.ts', 'export { conditional as office } from "./helpers";'],
    ['tests/helpers.ts', [
      'import * as vitest from "vitest";',
      'export const conditional = vitest.test.skipIf(true) as typeof vitest.test;',
      'export default conditional;',
    ].join('\n')],
  ]);
  const source = [
    'import check, { office as prove } from "./barrel";',
    'prove("named export", fn, 20_000);',
    'check("default export", fn, 30_000);',
  ].join('\n');
  expect(testDeadlineSites('tests/sample.test.ts', source, (file: string) => modules.get(file))).toEqual([
    { line: 2, expression: '20_000', allowed: false },
    { line: 3, expression: '30_000', allowed: false },
  ]);
});

it('checks namespace re-exports and recognizes only the canonical shared process budget', () => {
  const modules = new Map([
    ['tests/barrel.ts', 'export * as vt from "vitest"; export { processTimeout as budget } from "./deadlines";'],
  ]);
  const source = [
    'import { vt, budget } from "./barrel";',
    'const cases = vt.it.concurrent.each([1]);',
    'cases("ordinary process", fn, budget);',
    'cases("padded process", fn, budget * 2);',
    'cases("not a process budget", fn, waitedTestTimeout);',
  ].join('\n');
  expect(testDeadlineSites('tests/sample.test.ts', source, (file) => modules.get(file))).toEqual([
    { line: 3, expression: 'budget', allowed: true },
    { line: 4, expression: 'budget * 2', allowed: false },
    { line: 5, expression: 'waitedTestTimeout', allowed: false },
  ]);
});

it('uses the nearest binding without confusing a shadowing helper for a Vitest declaration', () => {
  const source = [
    'import { test } from "vitest";',
    'const office = test.skipIf(true);',
    'function helper() { const office = () => {}; office("local", fn, 20_000); }',
    'function takesOffice(office) { office("parameter", fn, 30_000); }',
    'describe("nested", () => { const alias = office; alias("test", fn, 40_000); });',
  ].join('\n');
  expect(testDeadlineSites('tests/sample.test.ts', source)).toEqual([
    { line: 5, expression: '40_000', allowed: false },
  ]);
});

it('finds deadlines in tagged, wrapped and indirect declarations', () => {
  const source = [
    "test.each`a`('tagged', () => {}, 98_000);",
    "it.each`a`('tagged options', { timeout: 98_001 }, fn);",
    "test('assertion', { timeout: 98_002 } as const, fn);",
    "test('constraint', fn, ({ timeout: 98_003 } satisfies Options));",
    "test('factory', makeOptions(), fn);",
    "test('assigned', fn, Object.assign({}, { timeout: 98_004 }));",
    "Reflect.apply(test, undefined, ['reflect', fn, 98_005]);",
    "const declarations = [it];",
    "declarations[0]('indexed', fn, 98_006);",
    "vi.setConfig(makeConfig());",
  ].join('\n');
  expect(testDeadlineSites('tests/sample.test.ts', source)).toEqual([
    { line: 1, expression: '98_000', allowed: false },
    { line: 2, expression: '98_001', allowed: false },
    { line: 3, expression: '98_002', allowed: false },
    { line: 4, expression: '98_003', allowed: false },
    { line: 5, expression: 'makeOptions()', allowed: false },
    { line: 6, expression: 'Object.assign({}, { timeout: 98_004 })', allowed: false },
    { line: 7, expression: '98_005', allowed: false },
    { line: 9, expression: '98_006', allowed: false },
    { line: 10, expression: 'makeConfig()', allowed: false },
  ]);
});

it('reports unresolved options even when named or spread into a literal', () => {
  const source = [
    'function run() {}',
    'const budget = makeOptions();',
    'test("named options", budget, run);',
    'test("spread options", { ...spreadOptions() }, run);',
    'test("conditional options", enabled ? conditionalOptions() : {}, run);',
    'vi.setConfig(({ testTimeout: 98_007 } as const));',
    'Reflect.apply(it, undefined, unknownArguments);',
    'test.todo("unresolved without callback", deferredOptions());',
  ].join('\n');
  expect(testDeadlineSites('tests/sample.test.ts', source)).toEqual([
    { line: 2, expression: 'makeOptions()', allowed: false },
    { line: 4, expression: 'spreadOptions()', allowed: false },
    { line: 5, expression: 'conditionalOptions()', allowed: false },
    { line: 6, expression: '98_007', allowed: false },
    { line: 7, expression: 'unknownArguments', allowed: false },
    { line: 8, expression: 'deferredOptions()', allowed: false },
  ]);
});

it('checks aliased suite configuration', () => {
  const configSource = 'const options = { testTimeout: 98_008 }; export default defineConfig({ test: options });';
  expect(testDeadlineSites('vitest.config.ts', configSource)).toEqual([
    { line: 1, expression: '98_008', allowed: false },
  ]);
});

it('checks deadlines passed through a spread tuple', () => {
  const testsSource = [
    'const args = ["spread", () => {}, 98_009] as const;',
    'test(...args);',
    'test("unknown spread", ...unknownArguments);',
  ].join('\n');
  expect(testDeadlineSites('tests/sample.test.ts', testsSource)).toEqual([
    { line: 1, expression: '98_009', allowed: false },
    { line: 3, expression: '...unknownArguments', allowed: false },
  ]);
});

it('does not mistake locally imported callbacks for unresolved options', () => {
  const source = 'import { run } from "./run"; test("no deadline", run);';
  const read = (file: string) => file === 'tests/run.ts' ? 'export function run() {}' : undefined;
  expect(testDeadlineSites('tests/sample.test.ts', source, read)).toEqual([]);
});

it('distinguishes a conditional callback and callback members from test options', () => {
  const source = [
    'import * as fixture from "./run";',
    'const callbacks = { run: () => {} };',
    'test("member", callbacks.run);',
    'test("namespace member", fixture.run);',
    'test("conditional", flag ? callbacks.run : fixture.run, 98_010);',
  ].join('\n');
  const read = (file: string) => file === 'tests/run.ts' ? 'export function run() {}' : undefined;
  expect(testDeadlineSites('tests/sample.test.ts', source, read)).toEqual([
    { line: 5, expression: '98_010', allowed: false },
  ]);
});

it('resolves array-index declarations where the array was defined', () => {
  const source = [
    'const declarations = [test];',
    'function run() {',
    '  const test = () => {};',
    '  declarations[0]("lexical alias", () => {}, 98_011);',
    '}',
  ].join('\n');
  expect(testDeadlineSites('tests/sample.test.ts', source)).toEqual([
    { line: 4, expression: '98_011', allowed: false },
  ]);
});
