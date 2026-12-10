// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rolldown } from 'rolldown';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { processTimeout } from './hostLifecycleHarness';

const fixture = path.resolve('tests/host/storageWriter.mjs');
const busy = ['EBUSY', 'EPERM', 'EACCES'];
const children: ChildProcess[] = [];
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-writers-'));
});

afterEach(async () => {
  await Promise.all(children.splice(0).map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const closed = once(child, 'close');
    child.kill('SIGKILL');
    await closed;
  }));
  fs.rmSync(root, { recursive: true, force: true });
}, processTimeout);

async function startWriters() {
  const entry = path.join(root, 'nodeFolder.mjs');
  const bundle = await rolldown({
    input: { nodeFolder: 'src/backend/nodeFolder.ts' },
    platform: 'node',
  });
  try {
    await bundle.write({ dir: root, format: 'esm', entryFileNames: '[name].mjs' });
  } finally {
    await bundle.close();
  }
  return Promise.all([startWriter(entry), startWriter(entry)]);
}

async function startWriter(entry: string) {
  const child = fork(fixture, [entry, root], { execArgv: [], stdio: ['pipe', 'inherit', 'inherit', 'ipc'] });
  children.push(child);
  const [ready] = await once(child, 'message');
  expect(ready).toBe('ready');
  const write = async (letter: string): Promise<unknown> => {
    const response = once(child, 'message');
    child.send(letter);
    const [result] = await response;
    return result;
  };
  return { child, write };
}

it('publishes whole values when two processes replace the same file', async () => {
  const [first, second] = await startWriters();
  const outcomes = await Promise.all([first.write('A'), second.write('B')]) as string[][];
  expect(outcomes.map((writes) => writes.length)).toEqual([50, 50]);
  const failures = outcomes.flat().filter((result) => result !== 'ok');
  expect(failures.filter((code) => !busy.includes(code))).toEqual([]);
  const value = fs.readFileSync(path.join(root, 'shared.data'), 'utf8');
  expect(value === 'A'.repeat(2 * 1024 * 1024) || value === 'B'.repeat(2 * 1024 * 1024)).toBe(true);
  expect(fs.readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
}, processTimeout);

it('replaces a file whole when a plain reader has opened the old value', () => {
  const folder = nodeFolder(root, []);
  const target = path.join(root, 'shared.data');
  folder.write('shared.data', 'old bytes');
  const reader = fs.openSync(target, 'r');
  let replaced = false;
  try {
    try {
      folder.write('shared.data', 'new bytes');
      replaced = true;
    } catch (error) {
      // Windows can refuse to replace an open destination. Retry after the reader closes.
      if (process.platform !== 'win32' || !busy.includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
    expect(fs.readFileSync(reader, 'utf8')).toBe('old bytes');
    expect(fs.readFileSync(target, 'utf8')).toBe(replaced ? 'new bytes' : 'old bytes');
    expect(fs.readdirSync(root)).toEqual(['shared.data']);
  } finally {
    fs.closeSync(reader);
  }
  if (!replaced) folder.write('shared.data', 'new bytes');
  expect(fs.readFileSync(target, 'utf8')).toBe('new bytes');
  expect(fs.readdirSync(root)).toEqual(['shared.data']);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
