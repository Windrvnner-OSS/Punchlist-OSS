import { beforeAll, describe, expect, test } from 'vitest';
import { currentProcessEntry } from '../../setup/processLaunchContext';
import { runChild } from '../../processChild';

function sentinel(name: string) {
  return runChild({
    name,
    file: process.execPath,
    args: ['-e', `require('node:fs').writeFileSync('${name}', 'started')`],
  });
}

describe('default hook cannot launch', () => {
  beforeAll(async () => {
    const entry = currentProcessEntry();
    expect(entry?.timeout).toBe(5_000);
    expect(entry?.kind).toBe('beforeAll');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(currentProcessEntry()).toBe(entry);
    await expect(sentinel('default-hook-sentinel')).rejects.toThrow(/beforeAll.*5000 ms/);
  });
  test('body following checked hook', () => {});
});

test('default body cannot launch', async ({ task }) => {
  expect(task.timeout).toBe(5_000);
  await expect(sentinel('default-body-sentinel')).rejects.toThrow(/default body cannot launch.*5000 ms/);
});
