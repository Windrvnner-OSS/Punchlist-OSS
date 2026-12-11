import { startChildAwaitingMessage } from '../childMessage';
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rolldown } from 'rolldown';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { JournalFile } from '../../src/backend/journalFile';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { clock, put, related } from './journalCrashRecords';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

let root: string;
let worker: string;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-process-'));
  worker = path.join(root, 'child.mjs');
  const bundle = await rolldown({ input: 'tests/backend/journalCrashChild.ts', platform: 'node' });
  try {
    await bundle.write({ file: worker, format: 'esm' });
  } finally {
    await bundle.close();
  }
});

afterAll(() => {
  if (root) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const folder = nodeFolder(dir, []);
  const open = () => {
    const journal = new JournalFile(folder, 'ops.json', clock);
    journal.refresh();
    return journal;
  };
  return { dir, folder, open, file: path.join(dir, 'ops.json') };
}

async function killAt(dir: string, mode: string, boundary: string) {
  const { child, message } = startChildAwaitingMessage({
    name: `journal crash fixture at ${boundary}`,
    kind: 'fork',
    file: worker,
    args: [dir, mode, boundary],
    options: { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  }, `Child exited before reaching ${boundary}`);
  try {
    expect(await message).toBe(boundary);
  } finally {
    await child.stop('hard');
  }
}

const stageBoundaries = ['before-stage', 'partial-stage', 'flushed-stage', 'placed'] as const;

test.each([...stageBoundaries, 'acknowledged'])('first placement survives process death at %s', async (at) => {
  const { dir, open } = fixture();
  await killAt(dir, 'first', at);
  const journal = open();
  const expected = at === 'placed' || at === 'acknowledged' ? related(1) : [];
  expect([...journal.entries()]).toEqual(expected.map(({ put }) => [put.id, put.env]));
  journal.commit([put('next')]);
  expect(open().get('next')).toEqual(put('next').put.env);
});

const appendBoundaries = ['before-append', 'partial-append', 'before-sync', 'synced', 'acknowledged'] as const;

test.each(appendBoundaries)('append survives process death at %s', async (at) => {
  const { dir, folder, open, file } = fixture();
  open().commit([put('one')]);
  await killAt(dir, 'append', at);
  const original = fs.readFileSync(file);
  const journal = open();
  expect(journal.get('one')).toEqual(put('one').put.env);
  const complete = at !== 'before-append' && at !== 'partial-append';
  expect(journal.get('two')).toEqual(complete ? put('two').put.env : undefined);
  if (at === 'partial-append') {
    const archive = folder.list().find((name) => name.startsWith('ops.damaged-'));
    expect(fs.readFileSync(path.join(dir, archive!))).toEqual(original);
  }
  journal.commit([put('next')]);
  expect([...open().entries()].map(([id]) => id)).toEqual(complete ? ['one', 'two', 'next'] : ['one', 'next']);
});

test.each([...stageBoundaries, ...appendBoundaries])('replacement and next append survive death at %s', async (at) => {
  const { dir, open } = fixture();
  const before = open();
  for (const mutation of related(1)) {
    before.commit([mutation]);
  }
  await killAt(dir, 'compact', at);
  const journal = open();
  const expected = related(2).map(({ put }) => [put.id, put.env] as const);
  for (const [id, env] of expected) {
    expect(journal.get(id)).toEqual(env);
  }
  const complete = at === 'before-sync' || at === 'synced' || at === 'acknowledged';
  expect(journal.get('two')).toEqual(complete ? put('two').put.env : undefined);
  if (!complete) {
    await killAt(dir, 'append', 'acknowledged');
  }
  expect([...open().entries()]).toEqual([...expected, ['two', put('two').put.env]]);
});
