// @vitest-environment node
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deserialize } from 'node:v8';
import { rolldown } from 'rolldown';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { windowStorage } from '../../src/backend/windowStorage';
import { processTimeout } from './hostLifecycleHarness';

const fixture = path.resolve('tests/desktop/storageWriter.mjs');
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
    child.kill();
    await closed;
  }));
  fs.rmSync(root, { recursive: true, force: true });
}, processTimeout);

async function startWriters() {
  const entry = path.join(root, 'storage.mjs');
  const bundle = await rolldown({
    input: {
      nodeFolder: 'src/backend/nodeFolder.ts',
      windowStorage: 'src/backend/windowStorage.ts',
    },
    platform: 'node',
  });
  try {
    await bundle.write({ dir: root, format: 'esm', entryFileNames: '[name].mjs' });
  } finally {
    await bundle.close();
  }
  fs.writeFileSync(entry, "export * from './nodeFolder.mjs';\nexport * from './windowStorage.mjs';\n");
  return Promise.all([startWriter(entry), startWriter(entry)]);
}

async function startWriter(entry: string) {
  const child = fork(fixture, [entry, root], { execArgv: [], stdio: ['pipe', 'inherit', 'inherit', 'ipc'] });
  children.push(child);
  const [ready] = await once(child, 'message');
  expect(ready).toBe('ready');
  const write = async (mode: string, key: string): Promise<unknown> => {
    const response = once(child, 'message');
    child.send({ mode, key });
    const [result] = await response;
    return result;
  };
  return { child, write };
}

it('publishes whole values when two processes replace the same file', async () => {
  const [first, second] = await startWriters();
  const outcomes = await Promise.all([first.write('file', 'A'), second.write('file', 'B')]) as string[][];
  expect(outcomes.map((writes) => writes.length)).toEqual([50, 50]);
  const failures = outcomes.flat().filter((result) => result !== 'ok');
  expect(failures.filter((code) => !busy.includes(code))).toEqual([]);
  const value = fs.readFileSync(path.join(root, 'shared.data'), 'utf8');
  expect(value === 'A'.repeat(2 * 1024 * 1024) || value === 'B'.repeat(2 * 1024 * 1024)).toBe(true);
  expect(fs.readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
}, processTimeout);

it('keeps acknowledged imports from two processes in a readable manifest', async () => {
  const [first, second] = await startWriters();
  const acknowledged: string[] = [];
  // Alternate at write boundaries so this checks persistence across processes independently of publish order.
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const [writer, prefix] of [[first, 'first'], [second, 'second']] as const) {
      const key = `${prefix}-${attempt}`;
      const result = await writer.write('import', key);
      expect(typeof result).toBe('boolean');
      if (result) acknowledged.push(key);
    }
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'window-imports.data'), 'utf8')) as string[];
  const keys = manifest.map((name) => {
    const text = fs.readFileSync(path.join(root, name), 'utf8');
    return deserialize(Buffer.from(text, 'base64')).key;
  });
  expect(acknowledged.length).toBeGreaterThan(0);
  expect(keys).toEqual(expect.arrayContaining(acknowledged));
  expect(fs.readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
}, processTimeout);

it('keeps every acknowledged import when publishes overlap', async () => {
  const [first, second] = await startWriters();
  expect(await first.write('overlap', 'first')).toBe('paused');
  const competingResult = await second.write('import', 'second');
  const firstResult = await resumeWriter(first.child);
  const results = [['first', firstResult], ['second', competingResult]] as const;
  const keys = await freshImportKeys();
  expect(firstResult).toBe(true);
  for (const [key, result] of results) {
    expect(typeof result).toBe('boolean');
    if (result) expect(keys).toContain(key);
  }
}, processTimeout);

async function resumeWriter(child: ChildProcess) {
  const published = once(child, 'message');
  child.stdin?.write('1');
  const [result] = await published;
  return result as unknown;
}

async function freshImportKeys() {
  const parts = await windowStorage(nodeFolder(root)).keptImports.read(() => {});
  if (typeof parts === 'string') throw new Error('The manifest did not reopen');
  return parts.map((part) => part.key).sort();
}

it('merges a stale staged update into the manifest published by the other process', async () => {
  const [first, second] = await startWriters();
  expect(await first.write('stage', 'first')).toBe('paused');
  expect(await second.write('import', 'second')).toBe(true);
  expect(await resumeWriter(first.child)).toBe(true);
  expect(await freshImportKeys()).toEqual(['first', 'second']);
}, processTimeout);

it('refuses a live lock within the retry budget and recovers after its owner exits', async () => {
  const [first, second] = await startWriters();
  expect(await first.write('overlap', 'first')).toBe('paused');
  expect(await freshImportKeys()).toEqual([]);
  expect(await second.write('import', 'while-held')).toBe(false);
  const abandoned = fs.readdirSync(root).filter((name) => name.startsWith('window-imports.lock-'));
  expect(abandoned).toHaveLength(1);
  const closed = once(first.child, 'close');
  first.child.kill();
  await closed;
  expect(await second.write('import', 'after-exit')).toBe(true);
  expect(await freshImportKeys()).toEqual(['after-exit']);
  expect(fs.readdirSync(root).filter((name) => name.startsWith('window-imports.lock-'))).toEqual([]);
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
