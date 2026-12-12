import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { LogRepository } from '../../src/backend/logRepository';
import { setup } from './aiKit';
import { q, texts, val } from './logRepositoryKit';


const clock = () => '2026-12-01T00:00:00Z';

const roots: string[] = [];
function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-replacement-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function replace(folder: ReturnType<typeof nodeFolder>, name: string, text: string) {
  const before = folder.journalCursor!(name)!;
  folder.write(name, text);
  const newer = Number(before.mtimeNs / 1_000_000_000n) + 2;
  fs.utimesSync(folder.pathOf!(name), newer, newer);
  const after = folder.journalCursor!(name)!;
  expect(after.size).toBe(before.size);
  expect(after.mtimeNs).toBeGreaterThan(before.mtimeNs);
}

it('sees an equal-size peer change file replacement on disk on the next sync', async () => {
  const root = tmp();
  const shared = nodeFolder(path.join(root, 'shared'));
  const open = (id: string) => new LogRepository({
    shared, local: nodeFolder(path.join(root, id)), label: id, user: () => id, newId: () => id, clock,
  });
  const peer = open('peer');
  const repo = open('here');
  try {
    val(await peer.transaction({ writes: [{ ...q('q1', 'one'), expectedRev: null }] }));
    val(await repo.sync());
    expect(await texts(repo, 'q1')).toEqual(['one']);
    const name = 'changes-peer-d1-0001.jsonl';
    val(await peer.transaction({ writes: [{ ...q('q2', 'one'), expectedRev: null }] }));
    const [first, second] = shared.read(name)!.trimEnd().split('\n');
    // The reader has seen only the first transaction. Restore that size with the second transaction's bytes.
    shared.write(name, first + '\n');
    replace(shared, name, second + '\n');
    val(await repo.sync());
    expect(await texts(repo, 'q2')).toEqual(['one']);
  } finally {
    await Promise.all([repo.close(), peer.close()]);
  }
});

it('replays an equal-size check file replacement on disk on the next read', async () => {
  const shared = nodeFolder(tmp());
  const name = 'checks-peer-d1.jsonl';
  const broad = [{ id: 'a', text: 'One' }, { id: 'b', text: 'Two' }];
  const { ai } = setup(() => '{}', {}, {
    shared, installId: 'here', checklist: () => ({ broad, product: [], sector: [] }),
  });
  const [first, second] = broad.map(({ id, text }) =>
    JSON.stringify({ v: 1, at: clock(), pc: 'peer', item: id, text, result: 'gap' }) + '\n');
  shared.write(name, first);
  expect(val(await ai.gaps('d1'))).toEqual([{ id: 'a', title: 'One' }]);
  replace(shared, name, second);
  expect(val(await ai.gaps('d1'))).toEqual([{ id: 'b', title: 'Two' }]);
  shared.append(name, first);
  expect(val(await ai.gaps('d1'))).toHaveLength(2);
});

it('does not read back a file this PC appended to when nothing else changed it', async () => {
  const root = tmp();
  const shared = nodeFolder(path.join(root, 'shared'));
  const reads: string[] = [];
  const counted = Object.assign(Object.create(shared), {
    read: (name: string) => (reads.push(name), shared.read(name)),
  });
  const repo = new LogRepository({
    shared: counted, local: nodeFolder(path.join(root, 'here')), label: 'here', user: () => 'here',
    newId: () => 'here', clock,
  });
  try {
    for (const id of ['q1', 'q2', 'q3', 'q4']) {
      val(await repo.transaction({ writes: [{ ...q(id, 'one'), expectedRev: null }] }));
      val(await repo.sync());
    }
    // the first sync reads the file once to learn what it holds; the later syncs find it unchanged
    expect(reads.length).toBeLessThanOrEqual(1);
  } finally {
    await repo.close();
  }
});
