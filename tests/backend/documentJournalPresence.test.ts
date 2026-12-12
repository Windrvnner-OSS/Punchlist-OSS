import fs from 'node:fs';
// @vitest-environment node
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { documentJournal, isGone } from '../../src/backend/documentJournal';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { dealFiles } from '../../src/backend/ownFile';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { ask, setup } from './aiKit';
import { tmp } from './docsKit';
import { withEvidenceDocs } from './evidenceDocsKit';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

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


it('notes 1,000 rejected positions only once when the same journal is replayed', () => {
  const sharedPath = path.join(tmp(), 'shared');
  const shared = nodeFolder(sharedPath);
  const name = 'docs-home-deal.jsonl';
  const broken = '{"broken":\n';
  const deep = '{"v":' + '['.repeat(20_000) + '0' + ']'.repeat(20_000) + '}\n';
  const raw = broken.repeat(500) + '{"v":{"toString":null}}\n' + deep + broken.repeat(498);
  shared.write(name, raw);
  const at = '2026-12-09T00:00:00Z';
  const local = nodeFolder(path.join(tmp(), 'local'));
  const journal = documentJournal({ shared, local, installId: 'office', clock: () => at });
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const replayed = journal.read('deal');
    expect(replayed.docs.size).toBe(0);
    expect(replayed.rejectedLines).toBe(1000);
    expect(notes).toHaveLength(1000);
    shared.write(name, raw + 'unfinished');
    const replayedAgain = journal.read('deal');
    expect(replayedAgain.rejectedLines).toBe(1000);
    expect(notes[500]?.text).toContain('Unsupported document journal version');
    expect(notes).toHaveLength(1000);
    expect(shared.read(name)).toBe(raw + 'unfinished');
  } finally {
    installErrorNotes(undefined);
  }
});


it('tells the chat model how many document journal lines could not be replayed', async () => {
  const shared = nodeFolder(path.join(tmp(), 'shared'));
  shared.write('docs-peer-d1.jsonl', '{"broken":\n'.repeat(1000));
  const journal = journalAt(shared, 'office', '2026-12-09T00:00:00Z');
  const answer = () => ({ text: 'Understood.', sources: [] });
  const fixture = setup(answer, { d1: [] }, {
    turn: answer,
    docs: withEvidenceDocs({
      records: () => [],
      attachedRoom: () => 'Attachments',
      wanted: async () => [],
      rejectedJournalLines: (dealId: string) => journal.read(dealId).rejectedLines,
    }),
  });
  expect(await fixture.ai.answer(ask('Is the document listing complete?'))).toMatchObject({ ok: true });
  expect(fixture.turns[0].prompt).toContain('1000 document journal lines could not be read.');
  expect(fixture.turns[0].prompt).not.toContain('{"broken":');
});

it('counts a damaged observation once per source journal even with a sync conflict copy', () => {
  const shared = nodeFolder(tmp());
  const text = '{"broken":\n';
  shared.write('docs-home-deal.jsonl', text);
  shared.write('docs-home-deal - Conflict.jsonl', text);
  shared.write('docs-peer-deal.jsonl', text);
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const journal = journalAt(shared, 'office', '2026-12-09T00:00:00Z');
    expect(journal.read('deal').rejectedLines).toBe(2);
    expect(notes).toHaveLength(2);
    expect(shared.read('docs-home-deal - Conflict.jsonl')).toBe(text);
  } finally {
    installErrorNotes(undefined);
  }
});

it('notes distinct corruption written at a previously rejected byte offset', () => {
  const sharedPath = path.join(tmp(), 'shared');
  const shared = nodeFolder(sharedPath);
  const name = 'docs-home-deal.jsonl';
  const at = '2026-12-09T00:00:00Z';
  const local = nodeFolder(path.join(tmp(), 'local'));
  const options = { shared, sharedPath, local, installId: 'office', clock: () => at };
  const journal = documentJournal(options);
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const malformed = '{"v":xx}\n';
    const future = '{"v":99}\n';
    expect(Buffer.byteLength(malformed)).toBe(Buffer.byteLength(future));
    shared.write(name, malformed);
    expect(journal.read('deal').rejectedLines).toBe(1);
    shared.write(name, future);
    fs.utimesSync(path.join(sharedPath, name), 1, 1);
    expect(journal.read('deal').rejectedLines).toBe(1);
    expect(notes).toHaveLength(2);
    expect(notes[1]?.text).toContain('Unsupported document journal version: 99');
  } finally {
    installErrorNotes(undefined);
  }
});

it.each(['append', 'same-length replacement'])('replays a sync %s to its own journal during a write', (kind) => {
  const shared = nodeFolder(path.join(tmp(), 'shared'));
  const local = nodeFolder(path.join(tmp(), 'local'));
  const at = '2026-12-09T00:00:00Z';
  const options = { shared, local, installId: 'office', clock: () => at };
  let arrive = false;
  const office = documentJournal({
    ...options,
    shared: {
      ...shared,
      append(name, text, observe) {
        if (arrive) {
          arrive = false;
          if (kind === 'append') {
            shared.append(name, JSON.stringify({ v: 1, pc: 'office', docId: 'synced', at }) + '\n');
          } else {
            const before = shared.read(name)!;
            const replaced = before.replace('"initial"', '"revised"');
            expect(replaced).toHaveLength(before.length);
            shared.write(name, replaced);
          }
        }
        shared.append(name, text, observe);
      },
    },
  });
  office.append('deal', { docId: 'initial' });
  expect([...office.read('deal').docs.keys()]).toEqual(['initial']);
  arrive = true;
  office.append('deal', { docId: 'local' });
  // The local copy retains the earlier observation, so healing may replay it alongside the sync replacement.
  const want = kind === 'append' ? ['initial', 'local', 'synced'] : ['initial', 'local', 'revised'];
  expect.soft([...office.read('deal').docs.keys()].sort()).toEqual(want);
  expect([...documentJournal(options).read('deal').docs.keys()].sort()).toEqual(want);
});


it('does not read the whole journal to verify an ordinary append', () => {
  const root = tmp();
  const shared = nodeFolder(path.join(root, 'shared'));
  const local = nodeFolder(path.join(root, 'local'));
  const clock = () => '2026-12-09T00:00:00Z';
  const name = 'docs-office-deal.jsonl';
  const history = Array.from({ length: 2000 }, (_, index) =>
    JSON.stringify({ v: 1, pc: 'office', docId: `historical-${index}`, at: clock() }),
  ).join('\n') + '\n';
  shared.write(name, history);
  local.write(name, history);
  const journal = documentJournal({ shared, local, clock, installId: 'office' });
  journal.append('deal', { docId: 'warm' });
  expect(journal.read('deal').docs.size).toBe(2001);
  const reads = vi.spyOn(shared, 'read');
  const bytes = vi.spyOn(fs, 'readSync');
  try {
    journal.append('deal', { docId: 'new', name: 'Résumé.pdf' });
    journal.append('deal', { docId: 'next' });
    expect(reads.mock.calls).toEqual([]);
    expect(bytes.mock.calls.reduce((total, call) => total + (call[1]?.byteLength ?? 0), 0)).toBeLessThan(512);
  } finally {
    reads.mockRestore();
    bytes.mockRestore();
  }
  expect(journal.read('deal').docs.size).toBe(2003);
});

it('reconciles a same-inode prefix rewrite inside the append window before returning records', () => {
  const shared = nodeFolder(path.join(tmp(), 'shared'));
  const local = nodeFolder(path.join(tmp(), 'local'));
  const at = '2026-12-09T00:00:00Z';
  const office = documentJournal({ shared, local, installId: 'office', clock: () => at });
  const name = 'docs-office-deal.jsonl';
  office.append('deal', { docId: 'initial' });
  expect(office.read('deal').docs.has('initial')).toBe(true);
  const revised = Buffer.from(JSON.stringify({ docId: 'revised', v: 1, pc: 'office', at }) + '\n');
  const write = fs.writeSync;
  const intercept = vi.spyOn(fs, 'writeSync').mockImplementationOnce(((...args: Parameters<typeof write>) => {
    const fd = fs.openSync(shared.pathOf!(name), 'r+');
    try {
      write(fd, revised, 0, revised.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    return write(...args);
  }) as typeof write);
  try {
    office.append('deal', { docId: 'local' });
  } finally {
    intercept.mockRestore();
  }
  expect([...office.read('deal').docs.keys()].sort()).toEqual(['initial', 'local', 'revised']);
});

it('does not replay unchanged peer history when reading after an ordinary append', () => {
  const disk = nodeFolder(path.join(tmp(), 'shared'));
  const local = nodeFolder(path.join(tmp(), 'local'));
  const at = '2026-12-09T00:00:00Z';
  const peerName = 'docs-peer-deal.jsonl';
  disk.write(peerName, JSON.stringify({ v: 1, pc: 'peer', docId: 'peer', at }) + '\n');
  const read = vi.spyOn(disk, 'read');
  const journal = documentJournal({ shared: disk, local, installId: 'office', clock: () => at });
  try {
    journal.append('deal', { docId: 'warm' });
    expect(journal.read('deal').docs.size).toBe(2);
    read.mockClear();
    journal.append('deal', { docId: 'new' });
    expect([...journal.read('deal').docs.keys()].sort()).toEqual(['new', 'peer', 'warm']);
    expect(read.mock.calls.map(([name]) => name)).toEqual(['docs-office-deal.jsonl']);
  } finally {
    read.mockRestore();
  }
});

it('replays a peer replacement even when its size and mtime match the cached file', () => {
  const root = tmp();
  const shared = nodeFolder(root);
  const local = nodeFolder(path.join(tmp(), 'local'));
  const name = 'docs-peer-deal.jsonl';
  const at = '2026-12-09T00:00:00Z';
  const text = (docId: string) => JSON.stringify({ v: 1, pc: 'peer', docId, at }) + '\n';
  const replace = (docId: string) => {
    shared.write(name, text(docId));
    fs.utimesSync(path.join(root, name), 1234567890, 1234567890);
  };
  replace('initial');
  const journal = documentJournal({ shared, local, installId: 'office', clock: () => at });
  expect(journal.read('deal').docs.has('initial')).toBe(true);
  journal.append('deal', { docId: 'local' });
  replace('revised');
  expect([...journal.read('deal').docs.keys()].sort()).toEqual(['local', 'revised']);
});

it('replays family outcomes and score replacements without changing the document roster', () => {
  const shared = nodeFolder(tmp());
  const at = '2026-12-09T00:00:00Z';
  const office = journalAt(shared, 'office', at);
  const home = journalAt(shared, 'home', at);
  office.append('deal', { docId: 'a' });
  const outcome = {
    kind: 'family' as const, input: ['a', 'b'], fingerprint: 'fingerprint',
    families: [], comparisons: [], scores: [], checkedMeaning: [], comparisonCandidates: [], gone: [],
  };
  office.appendFamily('deal', outcome);
  home.appendFamily('deal', { ...outcome, fingerprint: 'replacement' });
  office.appendFamily('deal', { kind: 'familyScores', model: 'first', scores: [['a', 'b', 0.6]] });
  home.appendFamily('deal', { kind: 'familyScores', model: 'second', scores: [['a', 'b', 0.9]] });
  const earlier = shared.read('families-office-deal.jsonl')!;
  shared.write('families-office-deal - Conflict.jsonl', earlier);
  expect(dealFiles(shared.list(), 'docs', 'deal')).toEqual(['docs-office-deal.jsonl']);
  for (const peer of [office, home]) {
    const replayed = peer.read('deal');
    expect([...replayed.docs.keys()]).toEqual(['a']);
    const outcomes = [...replayed.familyOutcomes.values()][0];
    expect([...outcomes.keys()]).toEqual(['fingerprint', 'replacement']);
    expect(replayed.familyScores.get('["a","b"]')).toEqual({ model: 'second', score: 0.9 });
    expect(replayed.rejectedLines).toBe(0);
  }
});

it('rejects malformed family payloads and unsupported versions without applying observations', () => {
  const shared = nodeFolder(tmp());
  const at = '2026-12-09T00:00:00Z';
  const header = { v: 1, pc: 'home', at };
  shared.write('families-home-deal.jsonl', [
    { ...header, v: 2, kind: 'familyScores', model: 'first', scores: [['a', 'b', 0.6]] },
    { ...header, kind: 'familyScores', model: 'first', scores: [['b', 'a', 0.6]] },
    { ...header, kind: 'family', input: ['a', 'b'], families: [{ versions: [] }] },
    { ...header, kind: 'observation', docId: 'phantom' },
  ].map((line) => JSON.stringify(line) + '\n').join(''));
  const replayed = journalAt(shared, 'office', at).read('deal');
  expect(replayed.rejectedLines).toBe(4);
  expect(replayed.docs.size).toBe(0);
});
