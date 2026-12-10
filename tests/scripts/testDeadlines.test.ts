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
    '  test("padded", () => {}, processTimeout * 2);',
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
    { line: 9, expression: 'processTimeout * 2', allowed: false },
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

const partitions = ['app', 'backend', 'other'] as const;
it.each(partitions)('has no unapproved deadlines in the real %s test files', (partition) => {
  expect(deadlineViolations(partition)).toEqual([]);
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
