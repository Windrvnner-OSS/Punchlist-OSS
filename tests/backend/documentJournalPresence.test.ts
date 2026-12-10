// @vitest-environment node
import { holdSharedStage } from './sharedFolderAdapterKit';
import { plantJournal } from './journalFixtures';
import path from 'node:path';
import { expect, it } from 'vitest';
import { documentJournal, isGone } from '../../src/backend/documentJournal';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { errorText } from '../../src/domain/result';
import { SaveNotConfirmed } from '../../src/backend/streamDelivery';
import { tmp } from './docsKit';

const journalAt = (shared: ReturnType<typeof nodeFolder>, installId: string, now: string) =>
  documentJournal({ shared, local: nodeFolder(path.join(tmp(), 'local')), installId, clock: () => now });

it('supersedes older peer sightings but preserves a later sighting after restart and clock skew', () => {
  const shared = nodeFolder(path.join(tmp(), 'shared'));
  const office = journalAt(shared, 'office', '2026-12-09T00:00:00Z');
  const home = journalAt(shared, 'home', '2026-12-01T00:00:00Z');
  const doc = { docId: 'agreement', name: 'Agreement.pdf', folder: '/deal', rel: 'Agreement.pdf' };
  office.append('deal', doc);
  home.append('deal', doc);
  home.append('deal', { docId: doc.docId, left: { folder: doc.folder, rel: doc.rel } });
  expect(isGone(office.read('deal').sight, doc.docId)).toBe(true);
  office.append('deal', doc);
  const restarted = journalAt(shared, 'office', '2026-12-10T00:00:00Z');
  expect(isGone(restarted.read('deal').sight, doc.docId)).toBe(false);
});

it('does not mark a peer arrival during a local append as already replayed', () => {
  const disk = nodeFolder(path.join(tmp(), 'shared'));
  const clock = () => '2026-12-09T00:00:00Z';
  const shared = {
    ...disk,
    publishExclusiveBytes(name: string, bytes: Uint8Array) {
      disk.publishExclusiveBytes(name, bytes);
      const peer = { v: 1, pc: 'home', docId: 'peer', at: clock(), folder: '/deal', rel: 'Peer.pdf' };
      plantJournal(disk, 'deal', [peer]);
    },
  };
  const office = documentJournal({ shared, local: nodeFolder(path.join(tmp(), 'local')), installId: 'office', clock });
  office.append('deal', { docId: 'local', folder: '/deal', rel: 'Local.pdf' });
  expect([...office.read('deal').docs.keys()].sort()).toEqual(['local', 'peer']);
});

it('keeps a refused observation as an exact private draft across restart', () => {
  const dir = path.join(tmp(), 'shared');
  const disk = nodeFolder(dir);
  const local = nodeFolder(path.join(tmp(), 'local'));
  const options = { shared: disk, local, installId: 'office', clock: () => '2026-12-09T00:00:00Z' };
  const refusal = holdSharedStage(dir, 'ENOSPC');
  const office = documentJournal(options);
  const observation = { docId: 'agreement', folder: '/deal', rel: 'Agreement.pdf' };
  expect(() => office.append('deal', observation)).toThrow('ENOSPC');
  refusal.mockRestore();
  expect(local.list().some((name) => name.startsWith('pending-save-'))).toBe(true);
  expect(documentJournal({ ...options, shared: disk }).read('deal').docs.size).toBe(0);
  expect(disk.list()).toEqual([]);
});

it('replays an exact pending observation after restart without another append', () => {
  const disk = nodeFolder(path.join(tmp(), 'shared'));
  const local = nodeFolder(path.join(tmp(), 'local'));
  let waiting = true;
  const cause = new Error('journal readback interrupted');
  const shared = {
    ...disk,
    readPublishedBytes(name: string) {
      if (waiting && name.startsWith('journal.')) throw cause;
      return disk.readPublishedBytes(name);
    },
  };
  const options = { shared, local, installId: 'office', clock: () => '2026-12-09T00:00:00Z' };
  const office = documentJournal(options);
  const observation = { docId: 'agreement', folder: '/deal', rel: 'Agreement.pdf', name: 'Agreement.pdf' };
  const error = (() => {
    try {
      office.append('deal', observation);
    } catch (error) {
      return error;
    }
  })();
  const [target] = disk.list().filter((name) => name.startsWith('journal.'));
  expect(error).toBeInstanceOf(SaveNotConfirmed);
  expect(error).toMatchObject({
    saveId: office.delivery('deal')?.saves[0]?.id, target,
  });
  expect(errorText((error as SaveNotConfirmed).cause)).toContain(cause.message);
  expect(office.read('deal').docs.size).toBe(0);
  waiting = false;
  const recovered = documentJournal(options);
  expect(recovered.read('deal').docs.get('agreement')).toMatchObject(observation);
  expect(disk.list().filter((name) => name.startsWith('journal.'))).toHaveLength(1);
});

it('keeps a committed retry successful when the journal reread fails', async () => {
  const dir = path.join(tmp(), 'shared');
  const disk = nodeFolder(dir);
  let unreadable = false;
  const shared = {
    ...disk,
    list() {
      if (unreadable) throw new Error('provider journal listing interrupted');
      return disk.list();
    },
  };
  const office = journalAt(shared, 'office', '2026-12-09T00:00:00Z');
  const refusal = holdSharedStage(dir, 'ENOSPC');
  try {
    expect(() => office.append('deal', { docId: 'agreement', folder: '/deal', rel: 'Agreement.pdf' }))
      .toThrow('ENOSPC');
  } finally {
    refusal.mockRestore();
  }
  const id = office.delivery('deal')!.saves[0].id;
  await office.withSnapshot('deal', async () => {
    unreadable = true;
    expect(office.retry('deal', id)).toMatchObject({
      status: 'committed',
      delivery: { saves: [{ id, effect: 'projection', cause: expect.stringContaining('provider journal listing') }] },
    });
    unreadable = false;
    expect(office.read('deal').docs.has('agreement')).toBe(true);
  });
  expect(disk.list().filter((name) => name.startsWith('journal.'))).toHaveLength(1);
});
