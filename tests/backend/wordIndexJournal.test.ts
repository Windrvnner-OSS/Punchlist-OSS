// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { documentJournal } from '../../src/backend/documentJournal';
import { readLines } from '../../src/backend/documentJournalLines';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { countPages, countWords, wordIndex } from '../../src/backend/wordIndex';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';

const deal = 'deal';
const clock = () => '2026-01-01T00:00:00.000Z';
const file = 'words-a-deal-1.jsonl';
const ids = Array.from({ length: 2_000 }, (_, index) => `doc${index}`);
const docs = ids.map((docId) => ({ docId, named: new Set<string>() }));
const query = new Set(['permit', 'schedule']);
const roots: string[] = [];

afterEach(() => {
  installErrorNotes(undefined);
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'word-journal-'));
  roots.push(root);
  const sharedPath = path.join(root, 'shared');
  const roomPath = path.join(root, 'room');
  fs.mkdirSync(sharedPath);
  fs.mkdirSync(roomPath);
  let lists = 0;
  function pc(installId: string) {
    const local = nodeFolder(path.join(root, installId));
    const shared = nodeFolder(sharedPath);
    const journal = documentJournal({
      shared: { ...shared, list: () => {
        lists++;
        return shared.list();
      } },
      local, installId, clock,
    });
    return wordIndex(journal);
  }
  return { a: pc('a'), b: pc('b'), sharedPath, roomPath, lists: () => lists };
}

function fill(index: ReturnType<typeof wordIndex>, roomPath: string, count = ids.length) {
  for (const [number, docId] of ids.slice(0, count).entries()) {
    const file = path.join(roomPath, `${docId}.txt`);
    fs.writeFileSync(file, `Environmental permit ${number} applies.\fPermit schedule and renewal.`);
    index.add(deal, docId, countPages(fs.readFileSync(file, 'utf8').split('\f')));
  }
}

function peerRow(docId: string, pages: unknown) {
  return JSON.stringify({ v: 1, pc: 'peer', at: clock(), kind: 'words', docId, pages });
}

it('replays 2,000 documents on a second PC with identical scores and cached has calls', () => {
  const { a, b, sharedPath, roomPath, lists } = fixture();
  fill(a, roomPath);
  expect(b.built(deal)).toBe(true);
  const before = lists();
  const started = performance.now();
  const covered = ids.every((id) => b.has(deal, id));
  const elapsed = performance.now() - started;
  expect(covered).toBe(true);
  expect(lists()).toBe(before);
  expect(b.score(deal, query, docs)).toEqual(a.score(deal, query, docs));
  const bytes = fs.statSync(path.join(sharedPath, file)).size;
  const bytesPerLine = (bytes / ids.length).toFixed(1);
  console.info(`Word journal: ${bytesPerLine} bytes/line; 2,000 has calls: ${elapsed.toFixed(2)} ms`);
});

it('sees a later delivery on the next score or built call', () => {
  const { a, b, roomPath } = fixture();
  expect(b.has(deal, ids[199])).toBe(false);
  fill(a, roomPath, 200);
  expect(b.has(deal, ids[199])).toBe(false);
  expect(b.score(deal, query, docs).get(ids[199])).toBeGreaterThan(0);
  expect(b.has(deal, ids[199])).toBe(true);
  a.add(deal, ids[200], countWords('Permit schedule.'));
  expect(b.has(deal, ids[200])).toBe(false);
  expect(b.built(deal)).toBe(true);
  expect(b.has(deal, ids[200])).toBe(true);
});

it('skips a torn last line and counts a conflict copy once', () => {
  const { a, b, sharedPath, roomPath } = fixture();
  fill(a, roomPath, 200);
  const expected = a.score(deal, query, docs);
  fs.copyFileSync(path.join(sharedPath, file), path.join(sharedPath, 'words-a-deal-1-PC.jsonl'));
  const torn = peerRow(ids[200], [{ d: ids[200], t: 'permit', n: [1], p: ['permit:1'] }]);
  fs.appendFileSync(path.join(sharedPath, file), torn);
  expect(b.score(deal, query, docs)).toEqual(expected);
  expect(b.has(deal, ids[199])).toBe(true);
  expect(b.has(deal, ids[200])).toBe(false);
});

it('rejects incomplete and invalid peer rows before they count as coverage', () => {
  const { a, b, sharedPath, roomPath } = fixture();
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  fill(a, roomPath, 200);
  const missingCounts = peerRow(ids[200], [{ d: ids[200], t: 'permit', p: ['permit:1'] }]);
  const invalidCounts = peerRow(ids[201], [{ d: ids[201], t: 'permit', n: [1], p: ['permit:NaN'] }]);
  fs.writeFileSync(path.join(sharedPath, 'words-peer-deal-1.jsonl'), [missingCounts, invalidCounts, ''].join('\n'));
  expect(b.built(deal)).toBe(true);
  expect(b.has(deal, ids[199])).toBe(true);
  expect(b.has(deal, ids[200])).toBe(false);
  expect(b.has(deal, ids[201])).toBe(false);
  expect(notes.filter(({ what }) => what.includes('words-peer-deal-1.jsonl'))).toHaveLength(2);
});

it('keeps local coverage during a shared outage and heals without another document change', () => {
  const { a, b, sharedPath, roomPath } = fixture();
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  const away = sharedPath + '-away';
  fill(a, roomPath, 200);
  fs.renameSync(sharedPath, away);
  fs.writeFileSync(sharedPath, 'unreachable');
  a.add(deal, ids[200], countWords('Environmental permit schedule.'));
  expect(a.has(deal, ids[200])).toBe(true);
  expect(a.score(deal, query, docs).get(ids[200])).toBeGreaterThan(0);
  expect(notes.some(({ what, text }) => what.includes('words-a-deal-1.jsonl') && text.includes('ENOTDIR'))).toBe(true);
  fs.rmSync(sharedPath);
  fs.renameSync(away, sharedPath);
  expect(b.built(deal)).toBe(true);
  expect(b.has(deal, ids[200])).toBe(false);
  const healed = a.score(deal, query, docs);
  expect(b.score(deal, query, docs)).toEqual(healed);
  expect(b.has(deal, ids[200])).toBe(true);
});

it('chooses the same later line on both PCs after independent reads of one document', () => {
  const { a, b, sharedPath, roomPath } = fixture();
  fill(a, roomPath, 200);
  expect(b.built(deal)).toBe(true);
  const original = path.join(sharedPath, file);
  const away = original + '.away';
  fs.renameSync(original, away);
  a.add(deal, ids[200], countWords('Turbine supply.'));
  b.add(deal, ids[200], countWords('Permit schedule.'));
  fs.appendFileSync(away, fs.readFileSync(original));
  fs.renameSync(away, original);
  const left = a.score(deal, query, docs);
  expect(left.get(ids[200])).toBeGreaterThan(0);
  expect(b.score(deal, query, docs)).toEqual(left);
  expect(a.score(deal, new Set(['turbine']), docs).get(ids[200])).toBe(0);
  a.add(deal, ids[200], countWords('Turbine maintenance.'));
  const updated = a.score(deal, query, docs);
  expect(updated.get(ids[200])).toBe(0);
  expect(b.score(deal, query, docs)).toEqual(updated);
});

it('keeps another deal out of this deal when a conflict copy name contains both scopes', () => {
  const { a, b, sharedPath, roomPath } = fixture();
  fill(a, roomPath, 200);
  const foreign = peerRow(ids[300], [{ d: ids[300], t: 'permit', n: [1], p: ['permit:1'] }]);
  fs.writeFileSync(path.join(sharedPath, 'words-peer-other-1-sync-conflict-deal-1.jsonl'), foreign + '\n');
  expect(b.has(deal, ids[199])).toBe(true);
  expect(b.has(deal, ids[300])).toBe(false);
});

it('reads the readable peer journals when one peer journal cannot be read', () => {
  const { a, b, sharedPath, roomPath } = fixture();
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  fill(a, roomPath, 200);
  fs.mkdirSync(path.join(sharedPath, 'words-broken-deal-1.jsonl'));
  expect(b.has(deal, ids[199])).toBe(true);
  expect(notes.some(({ what }) => what.includes('words-broken-deal-1.jsonl'))).toBe(true);
});

it.each([
  ['the largest safe order', { order: Number.MAX_SAFE_INTEGER }, Number.MAX_SAFE_INTEGER],
  ['one below the largest safe order', { order: Number.MAX_SAFE_INTEGER - 1 }, Number.MAX_SAFE_INTEGER],
  ['the latest date without an order', { at: '+275760-09-13T00:00:00.000Z' }, 8_640_000_000_000_001],
] as const)('replays word counts appended after %s', (_case, header, expectedOrder) => {
  const { a, b, sharedPath, roomPath } = fixture();
  fill(a, roomPath, 200);
  const target = ids[300];
  const invalid = ids[301];
  const rows = [target, invalid].map((id) =>
    JSON.parse(peerRow(id, [{ d: id, t: 'turbine', n: [1], p: ['turbine:1'] }])));
  fs.writeFileSync(path.join(sharedPath, 'words-peer-deal-1.jsonl'), [
    JSON.stringify({ ...rows[0], ...header }),
    JSON.stringify({ ...rows[1], order: Number.MAX_SAFE_INTEGER + 1 }),
    '',
  ].join('\n'));
  expect(b.has(deal, target)).toBe(true);
  expect(b.has(deal, invalid)).toBe(false);
  const updated = 'order' in header && expectedOrder === header.order ? ids[400] : target;
  b.add(deal, updated, countWords('Permit schedule.'));
  const written = JSON.parse(fs.readFileSync(path.join(sharedPath, 'words-b-deal-1.jsonl'), 'utf8'));
  expect(written.order).toBe(expectedOrder);
  expect(a.score(deal, query, docs).get(updated)).toBeGreaterThan(0);
  expect(b.score(deal, query, docs).get(updated)).toBeGreaterThan(0);
  expect(a.has(deal, invalid)).toBe(false);
});

it('reads a peer journal again after a read failure that left its size and date unchanged', () => {
  const { a, b, sharedPath, roomPath } = fixture();
  installErrorNotes(() => {});
  fill(a, roomPath, 200);
  expect(b.has(deal, ids[199])).toBe(true);
  const peerFile = path.join(sharedPath, 'words-peer-deal-1.jsonl');
  fs.writeFileSync(peerFile, peerRow(ids[300], [{ d: ids[300], t: 'permit', n: [1], p: ['permit:1'] }]) + '\n');
  const read = fs.readFileSync;
  const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(file).endsWith('words-peer-deal-1.jsonl')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return (read as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFileSync);
  try {
    expect(b.score(deal, query, docs).get(ids[300])).toBe(0);
    expect(b.has(deal, ids[300])).toBe(false);
  } finally {
    spy.mockRestore();
  }
  expect(b.score(deal, query, docs).get(ids[300])).toBeGreaterThan(0);
  expect(b.has(deal, ids[300])).toBe(true);
});

it('replays the lines of a file and its conflict copy once, not twice', () => {
  const { a, sharedPath, roomPath } = fixture();
  fill(a, roomPath, 50);
  const folder = nodeFolder(sharedPath);
  const read = (names: string[]) => {
    const marks = new Map(names.map((name) => [name, { size: folder.size(name) }]));
    return readLines(folder, names, deal, [], new Set(), marks).lines.length;
  };
  expect(read([file])).toBe(50);
  fs.copyFileSync(path.join(sharedPath, file), path.join(sharedPath, 'words-a-deal-1-PC.jsonl'));
  expect(read([file, 'words-a-deal-1-PC.jsonl'])).toBe(50);
});

it('loads healthy word rows during a peer metadata failure', () => {
  const { a, sharedPath, roomPath } = fixture();
  fill(a, roomPath, 200);
  const shared = nodeFolder(sharedPath);
  const peer = 'words-peer-deal-1.jsonl';
  const rows = ids.slice(200, 400).map((id) => peerRow(id, [{ d: id, t: 'permit', n: [1], p: ['permit:1'] }]));
  shared.write(peer, rows.join('\n') + '\n');
  let recovered = false;
  const index = wordIndex(documentJournal({
    local: nodeFolder(path.join(roomPath, 'reader')),
    shared: { ...shared, journalCursor: (name) => {
      if (name === peer && !recovered) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return shared.journalCursor!(name);
    } },
    installId: 'reader',
    clock,
  }));
  expect(index.built(deal)).toBe(true);
  expect(index.has(deal, ids[199])).toBe(true);
  expect(index.has(deal, ids[399])).toBe(false);
  recovered = true;
  expect(index.built(deal)).toBe(true);
  expect(index.has(deal, ids[399])).toBe(true);
});

it('drops vanished word rows after a partial replay', () => {
  const { a, b, sharedPath, roomPath } = fixture();
  fill(a, roomPath, 200);
  const broken = path.join(sharedPath, 'words-broken-deal-1.jsonl');
  fs.mkdirSync(broken);
  expect(b.built(deal)).toBe(true);
  expect(b.has(deal, ids[199])).toBe(true);
  fs.rmdirSync(broken);
  fs.unlinkSync(path.join(sharedPath, file));
  const cold = wordIndex(documentJournal({
    shared: nodeFolder(sharedPath), local: nodeFolder(path.join(roomPath, 'cold')), installId: 'cold', clock,
  }));
  expect(cold.built(deal)).toBe(false);
  expect(b.built(deal)).toBe(false);
  expect(b.has(deal, ids[199])).toBe(false);
});
