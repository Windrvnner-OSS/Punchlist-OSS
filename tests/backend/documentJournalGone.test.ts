// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { composeBackend } from '../../src/backend/compose';
import { expectOk } from '../expectOk';
import { documentJournal } from '../../src/backend/documentJournal';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { countWords, wordIndex } from '../../src/backend/wordIndex';

const deal = 'me_0000000000000001';
const other = 'me_0000000000000002';
const clock = () => '2026-01-01T00:00:00.000Z';
const ids = Array.from({ length: 200 }, (_, index) => `doc_${String(index).padStart(24, '0')}`);
const target = ids[0];
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function docsFile(scope: string, pc: string) {
  return `docs-${pc}-${scope}.jsonl`;
}

function sightings(pc: string, docs: string[], order: number) {
  return docs.map((docId) => row(pc, docId, order, { folder: 'room', rel: `${docId}.pdf` })).join('');
}

function row(pc: string, docId: string, order: number, observation: object) {
  return JSON.stringify({ v: 1, pc, docId, at: clock(), order, ...observation }) + '\n';
}

function denied(): never {
  throw Object.assign(new Error('peer journal denied'), { code: 'EACCES' });
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'document-journal-'));
  roots.push(root);
  const shared = nodeFolder(path.join(root, 'shared'));
  const local = nodeFolder(path.join(root, 'local'));
  const options = { local, clock, installId: 'reader' };
  const journal = documentJournal({ shared, ...options });
  const departure = row('office', target, 2, { left: { folder: 'room', rel: `${target}.pdf` } });
  shared.write(docsFile(deal, 'office'), sightings('office', ids, 1) + departure);
  return { root, shared, local, options, journal };
}

async function providerCopies(local: ReturnType<typeof nodeFolder>) {
  const service = new StandInService();
  const keeper = new StoreKeeper(service, local, { limit: 400, clock });
  await keeper.ensure(ids.map((docId) => ({
    docId, name: `${docId}.pdf`, read: () => Buffer.from(docId),
  })));
  expect(keeper.loaded()).toHaveLength(ids.length);
  return { keeper, remove: vi.spyOn(service, 'remove') };
}

it.each(['unreadable', 'missing from the read', 'torn'])('keeps provider copies when a peer journal is %s',
  async (fault) => {
    const { shared, local, options } = fixture();
    const { keeper, remove } = await providerCopies(local);
    const peer = docsFile(deal, 'peer');
    const later = sightings('peer', [target], 3);
    shared.write(peer, fault === 'torn' ? later.slice(0, -1) : later);
    let recovered = false;
    const journal = documentJournal({ ...options, shared: { ...shared, read: (name) => {
      if (name === peer && !recovered) {
        if (fault === 'unreadable') denied();
        if (fault === 'missing from the read') return null;
      }
      return shared.read(name);
    } } });
    await keeper.trim(journal.goneFromEveryScope);
    expect(remove).toHaveBeenCalledTimes(0);
    expect(journal.goneFromEveryScope(ids)).toEqual(new Set());
    shared.write(peer, later);
    recovered = true;
    expect(journal.goneFromEveryScope(ids)).toEqual(new Set());
    shared.remove(peer);
    expect(journal.goneFromEveryScope(ids)).toEqual(new Set([target]));
    await keeper.trim(journal.goneFromEveryScope);
    expect(remove).toHaveBeenCalledTimes(1);
  });

it('keeps provider copies when a standing scope arrives during replay', async () => {
  const { shared, local, options } = fixture();
  const { keeper, remove } = await providerCopies(local);
  const journal = documentJournal({ ...options, shared: { ...shared, read: (name) => {
    if (name === docsFile(deal, 'office')) shared.write(docsFile(other, 'peer'), sightings('peer', ids, 3));
    return shared.read(name);
  } } });
  const gone = vi.fn(journal.goneFromEveryScope);
  await keeper.trim(gone);
  expect(remove).toHaveBeenCalledTimes(0);
  expect(gone.mock.results[0].value).toEqual(new Set());
});

it.each(['a new peer file', 'an append'])('keeps provider copies when an already read scope receives %s',
  async (delivery) => {
    const { shared, local, options } = fixture();
    const { keeper, remove } = await providerCopies(local);
    const second = docsFile(other, 'office');
    shared.write(second, sightings('office', ids.slice(1), 1));
    const journal = documentJournal({ ...options, shared: { ...shared, read: (name) => {
      if (name === second) {
        const file = docsFile(deal, delivery === 'an append' ? 'office' : 'peer');
        shared.append(file, sightings('peer', [target], 3));
      }
      return shared.read(name);
    } } });
    const gone = vi.fn(journal.goneFromEveryScope);
    await keeper.trim(gone);
    expect(remove).toHaveBeenCalledTimes(0);
    expect(gone.mock.results[0].value).toEqual(new Set());
  });

it('keeps provider copies when a newline-aligned short read omits a later sighting', async () => {
  const { shared, local, options, journal: writer } = fixture();
  const { keeper, remove } = await providerCopies(local);
  const peer = docsFile(deal, 'peer');
  const prefix = sightings('peer', ids.slice(1), 3);
  shared.write(peer, prefix + sightings('peer', [target], 3));
  const journal = documentJournal({ ...options, shared: { ...shared, read: (name) => (
    name === peer ? prefix : shared.read(name)
  ) } });
  const words = wordIndex(writer);
  for (const docId of ids) words.add(deal, docId, countWords('Permit schedule.'));
  const gone = vi.fn(journal.goneFromEveryScope);
  await keeper.trim(gone);
  expect(remove).toHaveBeenCalledTimes(0);
  expect(gone.mock.results[0].value).toEqual(new Set());
  const queryDocs = ids.map((docId) => ({ docId, named: new Set<string>() }));
  expect(wordIndex(journal).score(deal, new Set(['permit']), queryDocs).get(ids[199])).toBeGreaterThan(0);
});

it.each(['metadata', 'read'])('loads healthy sightings and family scores during a peer %s failure', (fault) => {
  const { shared, options } = fixture();
  for (const pc of ['office', 'peer']) {
    const ownIds = pc === 'office' ? ids.slice(0, 100) : ids.slice(100);
    shared.write(docsFile(deal, pc), sightings(pc, ownIds, 1));
    const scores = ownIds.map((id) => [id, 'reference', 0.5]);
    shared.write(`families-${pc}-${deal}.jsonl`, row(pc, '', 1, { kind: 'familyScores', model: 'local', scores }));
  }
  let recovered = false;
  const blocked = (name: string, kind: string) => !recovered && fault === kind && name.includes('-peer-');
  const journal = documentJournal({ ...options, shared: { ...shared,
    journalCursor: (name) => blocked(name, 'metadata') ? denied() : shared.journalCursor!(name),
    read: (name) => blocked(name, 'read') ? denied() : shared.read(name),
  } });
  const first = journal.read(deal);
  expect(first.docs.size).toBe(100);
  expect(first.familyScores.size).toBe(100);
  recovered = true;
  const second = journal.read(deal);
  expect(second.docs.size).toBe(200);
  expect(second.familyScores.size).toBe(200);
  if (fault === 'read') {
    recovered = false;
    shared.append(docsFile(deal, 'peer'), sightings('peer', [target], 3));
    expect(journal.read(deal).docs.size).toBe(200);
    expect(journal.read(deal).familyScores.size).toBe(200);
    for (const name of shared.list()) shared.remove(name);
    expect(journal.read(deal).docs.size).toBe(0);
  }
});

it('sweeps a late pack for a confirmed deletion while incomplete replay preserves provider copies', async () => {
  const { root, shared, local } = fixture();
  const { keeper, remove } = await providerCopies(local);
  const backend = composeBackend({
    sharedPath: path.join(root, 'shared'), localPath: path.join(root, 'local'),
    workPath: path.join(root, 'work'), label: 'reader', user: () => 'reader',
    service: new StandInService(), clock,
  });
  onTestFinished(() => backend.close());
  expectOk(await backend.repo.transaction({ writes: [], purgeDeal: other }));
  fs.mkdirSync(path.join(root, 'shared', docsFile(deal, 'peer')));
  const late = `meaning-pack1-small-key-${other}-late.pack`;
  shared.write(late, 'delayed synchronized pack');
  expectOk(await backend.docs.freshen!(other));
  expect(shared.list()).not.toContain(late);
  const journal = documentJournal({ shared, local, clock, installId: 'reader' });
  await keeper.trim(journal.goneFromEveryScope);
  expect(remove).toHaveBeenCalledTimes(0);
});

it('preserves word coverage during a search through an unreadable journal', async () => {
  const { root, shared, local, options } = fixture();
  const { keeper, remove } = await providerCopies(local);
  const peer = documentJournal({ shared, local: nodeFolder(path.join(root, 'peer')), installId: 'peer', clock });
  const sighting = docsFile(deal, 'peer');
  const words = `words-peer-${deal}-1.jsonl`;
  let blocked = false;
  const journal = documentJournal({ ...options, shared: {
    ...shared,
    read(name) {
      if (blocked && (name === words || name === sighting)) denied();
      return shared.read(name);
    },
  } });
  const publisher = wordIndex(peer);
  const reader = wordIndex(journal);
  const pages = countWords('Permit schedule.');
  const [original, delivered] = ids;
  for (const id of ids.slice(2)) publisher.add(deal, id, pages);
  publisher.add(deal, original, pages);
  reader.built(deal);
  expect(reader.has(deal, original)).toBe(true);
  publisher.add(deal, delivered, pages);
  shared.write(sighting, sightings('peer', [target], 3));
  blocked = true;
  reader.score(deal, new Set(['permit']), ids.map((docId) => ({ docId, named: new Set<string>() })));
  expect(reader.has(deal, original)).toBe(true);
  expect(reader.has(deal, delivered)).toBe(false);
  await keeper.trim(journal.goneFromEveryScope);
  expect(remove).not.toHaveBeenCalled();
  blocked = false;
  reader.built(deal);
  expect(reader.has(deal, delivered)).toBe(true);
  shared.remove(words);
  reader.built(deal);
  expect(reader.has(deal, original)).toBe(false);
});

it('keeps earlier word rows visible while a peer journal reads back truncated', () => {
  const { shared, options } = fixture();
  const words = `words-peer-${deal}-1.jsonl`;
  const pages = countWords('Permit schedule.');
  const peer = documentJournal({
    shared, local: nodeFolder(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'peer-')))),
    installId: 'peer', clock,
  });
  const publisher = wordIndex(peer);
  const [first, second] = ids.slice(1);
  publisher.add(deal, first, pages);
  publisher.add(deal, second, pages);
  const whole = shared.read(words) ?? '';
  const reader = wordIndex(documentJournal({ shared, ...options }));
  reader.built(deal);
  expect(reader.has(deal, first)).toBe(true);
  expect(reader.has(deal, second)).toBe(true);
  const lines = whole.split('\n').filter(Boolean);
  shared.write(words, `${lines[0]}\n${lines[1].slice(0, 20)}`);
  reader.built(deal);
  expect(reader.has(deal, first)).toBe(true);
  expect(reader.has(deal, second)).toBe(true);
});
