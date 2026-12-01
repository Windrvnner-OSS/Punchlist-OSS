// @vitest-environment node
// A thrown file or folder error shows a fixed sentence, never its own words, which can name a provider (#1637).
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { nodeDocuments } from '../../src/backend/documents';
import { LogRepository, type Folder } from '../../src/backend/logRepository';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { nodeQaLogs } from '../../src/backend/qaLogs';

const PROVIDER = 'The Anthropic API said 529: overloaded';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-thrown-'));

afterEach(() => vi.restoreAllMocks());

describe('the Q&A log service', () => {
  it('says a fixed sentence when making a log throws', async () => {
    const folder = tmp();
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error(PROVIDER); });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const made = await nodeQaLogs({} as never).create!({ folder, file: 'Log.csv', bytes: new Uint8Array([1]) });
    expect(made).toEqual({ ok: false, error: { kind: 'failed', message: 'The log could not be made.' } });
  });
});

describe('the change log', () => {
  it('says a fixed sentence when a journal write throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const files = new Map<string, string>();
    const folder: Folder = {
      list: () => [...files.keys()],
      size: (n) => Buffer.byteLength(files.get(n) ?? ''),
      read: (n) => files.get(n) ?? null,
      append: (n, t) => { files.set(n, (files.get(n) ?? '') + t); },
      write: (n, t) => { if (n.startsWith('ops')) throw new Error(PROVIDER); files.set(n, t); },
    };
    const repo = new LogRepository({
      shared: folder, local: folder, label: 'Office', user: () => 'ann', clock: () => new Date(0).toISOString(),
      newId: () => 'office',
    });
    const write = { kind: 'op' as const, id: 'op1', data: { label: 'Add Q1' }, expectedRev: null };
    expect(await repo.transaction({ writes: [write] })).toEqual({
      ok: false, error: { kind: 'failed', message: 'The log could not be written' },
    });
  });
});

describe('the documents service', () => {
  it('says a fixed sentence when sending an attached file to the model service throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const root = tmp();
    const keeper = { ensure: async () => { throw new Error(PROVIDER); } };
    const docs = nodeDocuments({
      settleMs: 50, shared: nodeFolder(path.join(root, 'shared')), local: nodeFolder(path.join(root, 'local')),
      sharedPath: path.join(root, 'shared'), installId: 'office', keeper: keeper as never,
      clock: () => new Date(0).toISOString(), workPath: path.join(root, 'work'), folders: async () => [],
    } as never);
    const bytes = new TextEncoder().encode('Question,Answer\n1,Yes\n');
    expect(await docs.attach('d1', { name: 'Budget.csv', bytes })).toEqual({
      ok: false, error: { kind: 'failed', message: 'Budget.csv could not be loaded' },
    });
  });
});
