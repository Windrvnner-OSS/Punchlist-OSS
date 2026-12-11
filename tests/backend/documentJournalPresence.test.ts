// @vitest-environment node
import { countFolderReads, fixture, holdSharedStage } from './sharedFolderAdapterKit';
import { plantJournal } from './journalFixtures';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { documentJournal, isGone } from '../../src/backend/documentJournal';
import { admittedPlacement } from '../../src/backend/placementIndex';
import { PendingSaves } from '../../src/backend/pendingSaves';
import { publishedName, sealSave } from '../../src/backend/sealedSave';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { installErrorNotes } from '../../src/ports/errorNotes';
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

const at = '2026-12-09T00:00:00Z';
const seen = { v: 1, pc: 'peer', docId: 'agreement', at, folder: '/deal', rel: 'Agreement.pdf' };
const left = { v: 1, pc: 'peer', docId: seen.docId, at, left: { folder: seen.folder, rel: seen.rel } };

it('trims from one journal listing and reads only due or newly listed payloads', () => {
  const { folder, shared } = fixture();
  plantJournal(folder, 'departed', [left]);
  plantJournal(folder, 'standing', [{ ...seen, docId: 'other' }]);
  const journal = journalAt(folder, 'office', at);
  journal.readScopes(['departed', 'standing']);
  const list = vi.spyOn(folder, 'list');
  const disk = countFolderReads(shared);
  try {
    expect(journal.goneFromEveryScope([seen.docId])).toEqual(new Set([seen.docId]));
    expect(list).toHaveBeenCalledTimes(1);
    expect(disk.reads).toHaveLength(1); // one scheduled payload, no first-owner or classification reads

    const existing = new Set(folder.list());
    plantJournal(folder, 'new-owner', [seen]);
    const added = folder.list().find((name) => !existing.has(name));
    list.mockClear();
    disk.reads.length = 0;
    expect(journal.goneFromEveryScope([seen.docId])).toEqual(new Set()); // standing sighting vetoes removal
    expect(list).toHaveBeenCalledTimes(1);
    expect(disk.reads.filter((name) => name === added)).toHaveLength(1);
    expect(disk.reads.filter((name) => existing.has(name))).toHaveLength(1);
  } finally {
    disk.stop();
  }
});

function presenceSave(scope: string, id: string, line = seen) {
  return sealSave('journal', scope, id, [1], Buffer.from(JSON.stringify(line)));
}

function scopeRecovery(local: ReturnType<typeof nodeFolder>, scope: string) {
  const binding = JSON.stringify(['journal', scope, '']);
  return new PendingSaves(local, binding, binding);
}

it('does not trim when the listing or an unknown placement is unreadable', () => {
  const { folder, shared, privateFolder: local } = fixture();
  const journal = documentJournal({ shared: folder, local, installId: 'office', clock: () => at });
  plantJournal(folder, 'departed', [left]);
  expect(journal.goneFromEveryScope([seen.docId])).toEqual(new Set([seen.docId]));
  const list = vi.spyOn(folder, 'list').mockImplementationOnce(() => {
    throw new Error('incomplete journal listing');
  });
  expect(journal.goneFromEveryScope([seen.docId])).toEqual(new Set());
  list.mockRestore();

  const sealed = presenceSave('unknown', 'standing');
  const name = publishedName(sealed);
  const file = path.join(shared, name);
  fs.writeFileSync(file, Buffer.from('incomplete'));
  expect(journal.goneFromEveryScope([seen.docId])).toEqual(new Set());
});

it('does not trim while a recovery block with no draft is unresolved', () => {
  const { folder, privateFolder: local } = fixture();
  const journal = documentJournal({ shared: folder, local, installId: 'office', clock: () => at });
  plantJournal(folder, 'departed', [left]);
  const sealed = presenceSave('blocked', 'alias', { ...seen, docId: 'other' });
  expect(journal.goneFromEveryScope([seen.docId])).toEqual(new Set([seen.docId]));
  const recovery = scopeRecovery(local, 'blocked');
  const draft = recovery.freeze(sealed);
  recovery.update({ ...draft, unflushedTargets: [draft.target] }, 'committed');
  const alias = `${draft.target} (conflict)`;
  folder.publishExclusiveBytes(alias, sealed.bytes);
  expect(journal.goneFromEveryScope([seen.docId])).toEqual(new Set());
  expect(journal.goneFromEveryScope([seen.docId])).toEqual(new Set());
  expect(admittedPlacement(folder, alias)).toBeUndefined();
});

it('does not infer absence from a listing taken before a newly found scope recovers', () => {
  const { folder, privateFolder: local } = fixture();
  const journal = documentJournal({ shared: folder, local, installId: 'office', clock: () => at });
  plantJournal(folder, 'departed', [left]);
  plantJournal(folder, 'late', [{ ...seen, docId: 'other' }]);
  const standing = presenceSave('late', 'late-standing');
  const draft = scopeRecovery(local, 'late').freeze(standing);
  const corrupt = publishedName(presenceSave('unknown', 'corrupt'));
  const list = folder.list;
  vi.spyOn(folder, 'list').mockImplementationOnce(() => [corrupt, ...list()]);
  expect(list()).not.toContain(draft.target);
  const notes: string[] = [];
  installErrorNotes(({ text }) => notes.push(text));
  try {
    expect(journal.goneFromEveryScope([seen.docId])).toEqual(new Set());
    expect(notes.join(' ')).toContain(corrupt);
    expect(notes.join(' ')).toContain('Listed save is not readable yet');
  } finally {
    installErrorNotes(undefined);
  }
  expect(folder.list()).toContain(draft.target);
  expect(journal.goneFromEveryScope([seen.docId])).toEqual(new Set());
});

it.each([
  ['standing sighting', seen],
  ['unrelated departure', { ...left, docId: 'other' }],
])('does not trim with a vanished scope that retained a %s', (_description, prior) => {
  const { folder, shared } = fixture();
  const retained = sealSave('journal', 'vanished', 'retained', [1], Buffer.from(JSON.stringify(prior)));
  const name = publishedName(retained);
  folder.publishExclusiveBytes(name, retained.bytes);
  plantJournal(folder, 'departed', [left]);
  const journal = journalAt(folder, 'office', at);
  expect(journal.readScopes(['vanished', 'departed']).get('vanished')?.docs.has(prior.docId)).toBe(true);
  fs.unlinkSync(path.join(shared, name));
  expect(journal.goneFromEveryScope([seen.docId])).toEqual(new Set());
  expect(journal.delivery('vanished')?.incomplete).toBe(true);
});
