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
