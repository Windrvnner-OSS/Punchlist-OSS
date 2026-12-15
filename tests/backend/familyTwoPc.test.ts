import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { documentJournal } from '../../src/backend/documentJournal';
import { familyViews } from '../../src/backend/familyRound';
import { candidatePairKey } from '../../src/backend/meaningSearch';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { runFamilyRound } from './familyRoundKit';
import { Mem } from '../adapters/memRepo';

// Family outcomes and scores travel through the shared document journal: a second PC with its own views reuses them.
const pairs = 60;

function journals(stateVersions = true) {
  const shared = new Mem();
  const clock = () => '2026-12-09T00:00:00Z';
  const office = documentJournal({ shared, local: new Mem(), installId: 'office', clock });
  const home = documentJournal({ shared, local: new Mem(), installId: 'home', clock });
  for (let number = 0; number < pairs; number++) {
    const words = ['one', 'two', 'three', 'four', 'five', 'six'].map((word) => `${word}${number}`);
    for (const [side, folder, draft] of [['a', 'Jan', 1], ['b', 'Feb', 2]] as const) {
      const name = `Agreement${number}.pdf`;
      office.append('deal', {
        docId: `${side}${number}`, hash: `${side}${number}`, name, folder, rel: name,
        words: side === 'a' ? words : [...words, 'seven'],
        summary: 'Agreement', stated: stateVersions ? { version: { quote: `Draft ${draft}`, page: 1 } } : {},
      });
    }
  }
  return { office, home };
}

it('shows the first PC families on a second PC with its own views and no repeat scoring or model call', async () => {
  const { office, home } = journals();
  const calls = { score: 0, model: 0 };
  const officeView = familyViews();
  await runFamilyRound(office, 'deal', officeView, calls);
  const afterOffice = { ...calls };
  expect(afterOffice.score).toBeGreaterThan(0);
  const decided = officeView(office.read('deal')).decisions;
  expect(decided).toHaveLength(pairs);

  await runFamilyRound(home, 'deal', familyViews(), calls);
  const shown = familyViews()(home.read('deal'));
  expect(calls).toEqual(afterOffice);
  expect(shown.decisions).toEqual(decided);
  expect(shown.outcomes).toEqual(officeView(office.read('deal')).outcomes);
});

it('shows model-confirmed families on a second PC after the first PC made the model calls', async () => {
  const { office, home } = journals(false);
  const calls = { score: 0, model: 0 };
  const officeView = familyViews();
  await runFamilyRound(office, 'deal', officeView, calls);
  const afterOffice = { ...calls };
  expect(afterOffice.model).toBeGreaterThan(0);
  const decided = officeView(office.read('deal')).decisions;
  expect(decided).toHaveLength(pairs);

  await runFamilyRound(home, 'deal', familyViews(), calls);
  expect(calls).toEqual(afterOffice);
  expect(familyViews()(home.read('deal')).decisions).toEqual(decided);
});

const deal = 'me_0000000000000001';
const clock = () => '2026-01-01T00:00:00.000Z';
const ids = Array.from({ length: 200 }, (_, number) => `doc_${String(number).padStart(24, '0')}`);

function diskJournals() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'family-journal-'));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const shared = nodeFolder(path.join(root, 'shared'));
  const local = nodeFolder(path.join(root, 'local'));
  const writer = documentJournal({ shared, local, installId: 'a', clock });
  const reader = documentJournal({ shared, local: nodeFolder(path.join(root, 'reader')), installId: 'b', clock });
  return { shared, local, writer, reader };
}

it.each([
  ['the largest safe order', { order: Number.MAX_SAFE_INTEGER }, Number.MAX_SAFE_INTEGER],
  ['one below the largest safe order', { order: Number.MAX_SAFE_INTEGER - 1 }, Number.MAX_SAFE_INTEGER],
  ['the latest date without an order', { at: '+275760-09-13T00:00:00.000Z' }, 8_640_000_000_000_001],
] as const)('replays family scores appended after %s', (_case, header, expectedOrder) => {
  const { shared, writer, reader } = diskJournals();
  const peer = { v: 1, pc: 'z', at: clock(), kind: 'familyScores', model: 'local' };
  shared.write(`families-z-${deal}.jsonl`, [
    JSON.stringify({ ...peer, ...header, scores: ids.map((id) => [id, 'reference', 0.25]) }),
    JSON.stringify({ ...peer, order: Number.MAX_SAFE_INTEGER + 1, scores: [['invalid', 'reference', 0]] }),
    '',
  ].join('\n'));
  expect(writer.read(deal).familyScores.size).toBe(ids.length);
  const replacesPeer = !('order' in header && header.order === expectedOrder);
  const updated = replacesPeer ? ids[0] : 'new';
  writer.appendFamily(deal, { kind: 'familyScores', model: 'local', scores: [[updated, 'reference', 0.75]] });
  expect(JSON.parse(shared.read(`families-a-${deal}.jsonl`)!).order).toBe(expectedOrder);
  for (const pc of [writer, reader]) {
    const scores = pc.read(deal).familyScores;
    expect(scores.size).toBe(ids.length + (replacesPeer ? 0 : 1));
    expect(scores.get(candidatePairKey([updated, 'reference']))).toEqual({ model: 'local', score: 0.75 });
  }
});

it('keeps a sighting and its provider copy near the order limit and replays another sighting at the limit',
  async () => {
    const { shared, local, writer, reader } = diskJournals();
    const [target, departed] = ids;
    const sighting = (docId: string) => ({ docId, folder: 'room', rel: `${docId}.pdf` });
    const peer = { v: 1, pc: 'z', at: clock() };
    const departure = (docId: string, order: number) => ({
      ...peer, docId, order, left: { folder: 'room', rel: `${docId}.pdf` },
    });
    const peerFile = `docs-z-${deal}.jsonl`;
    shared.write(peerFile, [
      ...ids.map((id) => JSON.stringify({ ...peer, ...sighting(id) })),
      JSON.stringify(departure(target, Number.MAX_SAFE_INTEGER - 1)),
      '',
    ].join('\n'));
    writer.append(deal, sighting(target));
    const service = new StandInService();
    const keeper = new StoreKeeper(service, local, { limit: 400, clock });
    await keeper.ensure(ids.map((docId) => ({ docId, name: `${docId}.pdf`, read: () => Buffer.from(docId) })));
    expect(keeper.loaded()).toHaveLength(ids.length);
    const remove = vi.spyOn(service, 'remove');
    await keeper.trim(reader.goneFromEveryScope);
    expect(remove).not.toHaveBeenCalled();
    expect(keeper.loaded()).toContain(target);
    shared.append(peerFile, JSON.stringify(departure(departed, Number.MAX_SAFE_INTEGER)) + '\n');
    expect(reader.goneFromEveryScope(ids)).toEqual(new Set([departed]));
    writer.append(deal, sighting('new'));
    const written = shared.read(`docs-a-${deal}.jsonl`)!.trimEnd().split('\n').map((line) => JSON.parse(line));
    expect(written.map(({ order }) => order)).toEqual([Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);
    expect(reader.read(deal).docs.get('new')).toMatchObject({ rel: 'new.pdf' });
  });
