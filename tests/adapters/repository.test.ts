import fs from 'node:fs';
import { processDeadlines } from '../setup/processDeadlines';
import os from 'node:os';
import path from 'node:path';
import { nodeFolder } from '../../src/backend/nodeFolder';
import type { Folder } from '../../src/backend/logRepository';
import { describe, it, expect, vi } from 'vitest';
import { contract, type Made } from './contract';
import { Mem, memRepo, quota } from './memRepo';
import { expectOk } from '../expectOk';
import { mockDocuments } from './mocks';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const at = () => '2026-11-09T10:00:00.000Z';

function refuseSharedWrite(local: Folder, shared: Folder) {
  const append = local.append.bind(local);
  const reached: string[] = [];
  const first = vi.spyOn(local, 'append').mockImplementation((name, text) => {
    append(name, text);
    if (text.includes('"id":"qa-new"')) reached.push('local');
  });
  const second = vi.spyOn(shared, 'append').mockImplementationOnce((_name, text) => {
    if (text.includes('"id":"qa-new"')) reached.push('shared');
    throw quota();
  });
  return { reached: () => reached, restore: () => { first.mockRestore(); second.mockRestore(); } };
}

type LocalFolder = Mem | ReturnType<typeof nodeFolder>;

function repositoryFixture(
  shared: Folder, local: LocalFolder, newLocal: () => LocalFolder, cleanup: () => void,
): Made {
  const handles: ReturnType<typeof memRepo>[] = [];
  const open = (folder: Mem | ReturnType<typeof nodeFolder>, label: string) => {
    const repo = memRepo(at, { shared, local: folder, label });
    handles.push(repo);
    return repo;
  };
  return {
    repo: open(local, 'Office'),
    other: () => open(newLocal(), 'Laptop'),
    reopen: () => open(local, 'Office'),
    refuseSecondWrite: () => refuseSharedWrite(local, shared),
    close: async () => {
      try {
        await Promise.all(handles.map((repo) => repo.close()));
      } finally {
        cleanup();
      }
    },
  };
}

contract('repository change files in memory', () =>
  repositoryFixture(new Mem(), new Mem(), () => new Mem(), () => {}));

contract('repository change files on disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-repo-contract-'));
  const folder = (name: string) => nodeFolder(path.join(dir, name), []);
  return repositoryFixture(folder('shared'), folder('office'), () => folder('laptop'), () => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('mock document service', () => {
  it('indexes to completion and announces once', async () => {
    let announced = 0;
    const docs = mockDocuments({ latency: [0, 0], onIndexed: () => { announced++; } });
    const started = await docs.index('d1', [{
      path: 'C:/Deals/Proseware/A', label: 'A', files: 40, size: '0.1 GB', indexed: 0, reviewed: 0,
    }]);
    expectOk(started);
    let done = false; let polls = 0;
    while (!done && polls++ < 60) {
      const p = await docs.poll('d1');
      expectOk(p);
      if (p.ok) done = p.value.done;
    }
    expect(done).toBe(true); expect(announced).toBe(1);
    await docs.poll('d1'); expect(announced).toBe(1);
  });
});
