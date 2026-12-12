import { existsSync, writeFileSync } from 'node:fs';
import {
  afterAll, afterEach, aroundAll, aroundEach, beforeAll, beforeEach,
  describe, expect, test, TestRunner, vi,
} from 'vitest';
import { currentProcessEntry, type ProcessEntry } from '../../setup/processLaunchContext';
import { processDeadlines } from '../../setup/processDeadlines';
import { runChild, startChild } from '../../processChild';
import { admitChild, withProcessWorkLimitForTest } from '../../processChildLadder';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

function observe(kind: ProcessEntry['kind']) {
  const entry = currentProcessEntry();
  expect(entry?.kind, `effective entry for ${kind}`).toBe(kind);
  if (!entry) throw new Error('Missing launch entry');
  return entry;
}

async function entry(kind: ProcessEntry['kind']) {
  const before = observe(kind);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const after = observe(kind);
  expect(after).toBe(before);
  expect(after.timeout).toBe(60_000);
  expect(after.outerBy - after.enteredAt).toBeCloseTo(60_000, 8);
  expect(after.approved).toBe(true);
  expect(admitChild(kind).outerBy).toBe(after.outerBy);
  console.log('ENTRY', kind, after.phase, after.label);
  return after;
}

let previous: ProcessEntry;
let innerFinished = -Infinity;
let cleanups = 0;
beforeAll(async () => {
  expect(TestRunner.getCurrentTest()).toBeUndefined();
  previous = await entry('beforeAll');
  return () => { cleanups++; };
});
beforeAll(async () => {
  const current = await entry('beforeAll');
  expect(current.enteredAt).toBeGreaterThan(previous.enteredAt);
  expect(current.label).not.toBe(previous.label);
});
beforeEach(async () => { await entry('beforeEach'); });
afterEach(async () => {
  await entry('afterEach');
  innerFinished = observe('afterEach').enteredAt;
});
afterAll(async () => {
  expect(TestRunner.getCurrentTest()).toBeUndefined();
  await entry('afterAll');
});

function around(kind: 'aroundAll' | 'aroundEach') {
  return async (run: () => Promise<void>) => {
    const setup = await entry(kind);
    const ceiling = setup.outerBy;
    expect(setup.phase).toBe('setup');
    await run();
    const teardown = await entry(kind);
    expect(teardown.phase).toBe('teardown');
    expect(teardown.enteredAt).toBeGreaterThan(innerFinished);
    expect(teardown.enteredAt).toBeGreaterThan(setup.enteredAt);
    expect(setup.outerBy).toBe(ceiling);
    if (kind === 'aroundAll') expect(cleanups).toBe(1);
  };
}
aroundAll(around('aroundAll'));
aroundEach(around('aroundEach'));

const withFixture = test.extend('marker', 'injected');
let attempt: ProcessEntry | undefined;
withFixture('retried body', { retry: 1 }, async ({ marker }) => {
  expect(marker).toBe('injected');
  const current = await entry('test');
  if (!attempt) {
    attempt = current;
    expect(false).toBe(true);
  }
  expect(current.label).toBe(attempt.label);
  expect(current.enteredAt).toBeGreaterThan(attempt.enteredAt);
});

describe.concurrent('parallel bodies', () => {
  let arrived = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  for (const name of ['first', 'second']) test(name, async () => {
    const first = observe('test');
    if (++arrived === 2) release();
    await barrier;
    expect((await entry('test')).label).toContain(name);
    expect(observe('test')).toBe(first);
  });
});

test('shared registration launches a real sentinel', async ({ task }) => {
  expect(task.timeout).toBe(60_000);
  const file = 'admitted-sentinel';
  const result = await runChild({
    name: 'approved sentinel',
    file: process.execPath,
    args: ['-e', `require('node:fs').writeFileSync('${file}', 'started')`],
  });
  expect(result.code).toBe(0);
  expect(existsSync(file)).toBe(true);
  writeFileSync('admission-confirmed', 'yes');
});

describe('around continuation does not lend its clock to an owned child', () => {
  let setupChild: ReturnType<typeof startChild>;
  aroundEach(async (run) => {
    const setup = await entry('aroundEach');
    setupChild = withProcessWorkLimitForTest(250, () => startChild({
      name: 'around setup child', file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000);'],
    }));
    await run();
    const teardown = await entry('aroundEach');
    expect(teardown.enteredAt).toBeGreaterThan(setup.enteredAt);
    await expect(setupChild.result).rejects.toThrow('Timed out waiting for around setup child');
  });
  test('inner body has its own registration', async () => {
    const inner = await entry('test');
    expect(inner.label).toContain('inner body has its own registration');
    await expect(setupChild.result).rejects.toThrow('Timed out waiting for around setup child');
  });
});

test('managed fork observes bootstrap IPC before cooperative shutdown', async () => {
  const file = 'owned-ipc.cjs';
  writeFileSync(file, `
    process.on('message', (message) => {
      if (message === 'shutdown') {
        require('node:fs').writeSync(1, 'drained');
        process.disconnect();
      }
    });
    process.send('ready');
  `);
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => { markReady = resolve; });
  const child = startChild({
    kind: 'fork', name: 'owned IPC bootstrap', file,
    onMessage: (message) => { if (message === 'ready') markReady(); },
  });
  await Promise.race([ready, child.result]);
  await child.stop('provider-host');
  expect(await child.result).toMatchObject({ code: 0, signal: null, stdout: 'drained' });
});
