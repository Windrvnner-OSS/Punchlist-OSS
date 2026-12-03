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
});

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
  const child = fork(fixture, [entry, root], { execArgv: [] });
  children.push(child);
  const [ready] = await once(child, 'message');
  expect(ready).toBe('ready');
  return async (mode: string, key: string): Promise<unknown> => {
    const response = once(child, 'message');
    child.send({ mode, key });
    const [result] = await response;
    return result;
  };
}

it('publishes whole values when two processes replace the same file', async () => {
  const [first, second] = await startWriters();
  const outcomes = await Promise.all([first('file', 'A'), second('file', 'B')]) as string[][];
  expect(outcomes.map((writes) => writes.length)).toEqual([50, 50]);
  const failures = outcomes.flat().filter((result) => result !== 'ok');
  expect(failures.filter((code) => !busy.includes(code))).toEqual([]);
  const value = fs.readFileSync(path.join(root, 'shared.data'), 'utf8');
  expect(value === 'A'.repeat(2 * 1024 * 1024) || value === 'B'.repeat(2 * 1024 * 1024)).toBe(true);
  expect(fs.readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
}, 15_000);

it('keeps acknowledged imports from two processes in a readable manifest', async () => {
  const [first, second] = await startWriters();
  const acknowledged: string[] = [];
  // Alternate at write boundaries so this checks persistence across processes independently of publish order.
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const [writer, prefix] of [[first, 'first'], [second, 'second']] as const) {
      const key = `${prefix}-${attempt}`;
      const result = await writer('import', key);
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
}, 15_000);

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
});
