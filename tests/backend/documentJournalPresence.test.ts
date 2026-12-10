// @vitest-environment node
import path from 'node:path';
import { expect, it } from 'vitest';
import { documentJournal, isGone } from '../../src/backend/documentJournal';
import { nodeFolder } from '../../src/backend/nodeFolder';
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

function relationActors() {
  const shared = nodeFolder(path.join(tmp(), 'shared'));
  const first = '2026-12-09T00:00:00Z';
  const later = '2026-12-09T01:00:00Z';
  const office = journalAt(shared, 'office', first);
  const home = journalAt(shared, 'home', later);
  office.append('deal', { docId: 'agreement', folder: '/deal', rel: 'Agreement.pdf', summary: 'Agreement' });
  return { office, home, first, later };
}

it('two PCs writing the same next relation try replay as one try', () => {
  const { office, home, later } = relationActors();
  office.append('deal', { docId: 'agreement', relationTried: 1 });
  home.append('deal', { docId: 'agreement', relationTried: 1 });
  expect(office.read('deal').docs.get('agreement')?.relationAttempt).toEqual({ tries: 1, at: later });
});

it('a lower count does not move the winning relation attempt', () => {
  const { office, home, first } = relationActors();
  office.append('deal', { docId: 'agreement', relationTried: 2 });
  home.append('deal', { docId: 'agreement', relationTried: 1 });
  expect(office.read('deal').docs.get('agreement')?.relationAttempt).toEqual({ tries: 2, at: first });
});

it('successful relation clears failure and ignores a later-sorted miss for the resolved stage', () => {
  const { office, home } = relationActors();
  office.append('deal', { docId: 'agreement', relationTried: 1 });
  const relations = { same: [], reason: 'Independent' };
  office.append('deal', { docId: 'agreement', relations });
  home.append('deal', { docId: 'agreement', relationTried: 2 });
  const record = office.read('deal').docs.get('agreement');
  expect(record?.relations).toEqual(relations);
  expect(record?.relationAttempt).toBeUndefined();
});
