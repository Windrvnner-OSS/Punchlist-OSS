// @vitest-environment node
// A longer timeout that pads the whole suite hides a regression (docs/review-prompt.md): the suite keeps vitest's own
// deadlines, and a test that needs longer passes its own, as `processTimeout` does for real-disk tests.
import { expect, it } from 'vitest';
import config from '../../vitest.config';
import { testDeadlineSites } from '../../scripts/test-deadline-sites.mjs';

it('leaves the suite on vitest\'s default test deadline', () => {
  expect(config.test?.testTimeout).toBeUndefined();
});

it('leaves the suite on vitest\'s default hook deadline', () => {
  expect(config.test?.hookTimeout).toBeUndefined();
});

it('finds padded deadlines in nested and parameterized Vitest declarations and config', () => {
  const source = [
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
  expect(testDeadlineSites('sample.test.ts', source)).toEqual([
    { line: 1, expression: '120_000', allowed: false },
    { line: 1, expression: 'processTimeout', allowed: true },
    { line: 2, expression: '60_000', allowed: false },
    { line: 4, expression: '25_000', allowed: false },
    { line: 5, expression: 'processTimeout', allowed: true },
    { line: 6, expression: '5000', allowed: true },
    { line: 8, expression: 'processTimeout * 2', allowed: false },
    { line: 9, expression: '10_000', allowed: false },
  ]);
});
