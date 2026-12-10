// @vitest-environment node
import path from 'node:path';
import { expect, it } from 'vitest';
import { documentJournal, isGone } from '../../src/backend/documentJournal';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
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
    append(name: string, text: string) {
      disk.append(name, text);
      const peer = { v: 1, pc: 'home', docId: 'peer', at: clock(), folder: '/deal', rel: 'Peer.pdf' };
      disk.append('docs-home-deal.jsonl', JSON.stringify(peer) + '\n');
    },
  };
  const office = documentJournal({ shared, local: nodeFolder(path.join(tmp(), 'local')), installId: 'office', clock });
  office.append('deal', { docId: 'local', folder: '/deal', rel: 'Local.pdf' });
  expect([...office.read('deal').docs.keys()].sort()).toEqual(['local', 'peer']);
});

it('keeps a shared observation when the local copy fails and restores it on restart', () => {
  const shared = nodeFolder(path.join(tmp(), 'shared'));
  const local = nodeFolder(path.join(tmp(), 'local'));
  const clock = () => '2026-12-09T00:00:00Z';
  const options = { shared, local, installId: 'office', clock };
  const office = documentJournal({
    ...options,
    local: { ...local, append: () => { throw new Error('ENOSPC'); } },
  });
  const doc = { docId: 'agreement', folder: '/deal', rel: 'Agreement.pdf' };
  expect(() => office.append('deal', doc)).not.toThrow();
  expect([...office.read('deal').docs.keys()]).toEqual(['agreement']);
  const restarted = documentJournal(options);
  expect(restarted.read('deal')).toEqual(office.read('deal'));
  expect(local.read('docs-office-deal.jsonl')).toBe(shared.read('docs-office-deal.jsonl'));
});

it('throws on a shared refusal without keeping the observation locally', () => {
  const shared = nodeFolder(path.join(tmp(), 'shared'));
  const local = nodeFolder(path.join(tmp(), 'local'));
  const office = documentJournal({
    shared: { ...shared, append: () => { throw new Error('ENOSPC'); } },
    local,
    installId: 'office',
    clock: () => '2026-12-09T00:00:00Z',
  });
  expect(() => office.append('deal', { docId: 'agreement', folder: '/deal', rel: 'Agreement.pdf' })).toThrow('ENOSPC');
  expect(local.read('docs-office-deal.jsonl')).toBeNull();
  expect(office.read('deal').docs.size).toBe(0);
});

it('Rejected document journal lines stay reachable', () => {
  const shared = nodeFolder(path.join(tmp(), 'shared'));
  const name = 'docs-home-deal.jsonl';
  const at = '2026-12-09T00:00:00Z';
  const valid = Array.from({ length: 1000 }, (_, index) => (
    JSON.stringify({ v: 1, pc: 'home', docId: `doc-${index}`, at })
  ));
  const raw = [...valid.slice(0, 500), '{"broken":', '{"v":2,"docId":"future"}',
    JSON.stringify({ v: 1, at }), JSON.stringify({ v: 1, docId: 'no-time' }), ...valid.slice(500)].join('\n') + '\n';
  shared.write(name, raw);
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    expect(journalAt(shared, 'office', at).read('deal').docs.size).toBe(1000);
    expect(shared.read(name)).toBe(raw);
    expect(notes).toHaveLength(4);
    expect(notes.every(({ what }) => what.includes(name))).toBe(true);
    expect(notes.map(({ text }) => text)).toEqual([
      expect.stringMatching(/JSON/), expect.stringMatching(/version/),
      expect.stringMatching(/docId/), expect.stringMatching(/\bat\b/),
    ]);
  } finally {
    installErrorNotes(undefined);
  }
});
