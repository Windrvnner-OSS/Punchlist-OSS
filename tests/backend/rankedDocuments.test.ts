// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { nodeAi, type AiDocs } from '../../src/backend/ai';
import type { DocRecord } from '../../src/backend/documents';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { countPages, wordIndex } from '../../src/backend/wordIndex';
import { ok, resultValue } from '../../src/domain/result';
import { Mem, memRepo } from '../adapters/memRepo';

const DEAL = 'd1';
const ROOM = '/fixtures/VDR';

function doc(docId: string, rel: string): DocRecord {
  return { docId, name: rel.split('/').pop()!, folder: ROOM, rel, hash: docId, size: 1, pages: 1 };
}

function setup() {
  const index = wordIndex(new Mem());
  const rooms = new Map<string, DocRecord[]>();
  const wanted = vi.fn<AiDocs['wanted']>(async () => []);
  const docs: AiDocs = {
    wordIndex: index,
    records: (dealId) => rooms.get(dealId) ?? [],
    attachedRoom: () => 'Attachments',
    wanted,
  };
  const service = new StandInService(async () => '{}');
  const models = vi.spyOn(service, 'models');
  const complete = vi.spyOn(service, 'complete');
  const keeper = new StoreKeeper(service, new Mem());
  const ai = nodeAi({ service, keeper, repo: memRepo(), docs });

  function add(record: DocRecord, pages: string[], dealId = DEAL) {
    const room = rooms.get(dealId) ?? [];
    room.push(record);
    rooms.set(dealId, room);
    index.add(dealId, record.docId, countPages(pages));
  }

  return { ai, add, docs, models, complete, wanted };
}

it('ranks indexed page matches and expands short names on a cold read', async () => {
  const { ai, add, models, complete, wanted } = setup();
  add(doc('supply', 'Contracts/Exhibit A.pdf'), ['Introduction', 'power purchase agreement']);
  add(doc('permit', 'Exhibit B.pdf'), ['permit']);
  add(doc('other-deal', 'Exhibit C.pdf'), ['power purchase agreement'], 'd2');
  add(doc('definition', 'Network Access Protocol (NAP)/Reference.pdf'), ['Introduction']);
  add(doc('protocol', 'Exhibit D.pdf'), ['Introduction', 'network access protocol']);

  expect(await ai.rankDocuments!(DEAL, 'PPA')).toEqual(ok([
    { docId: 'supply', name: 'Exhibit A.pdf', folder: 'VDR/Contracts', rank: 1 },
  ]));
  const learned = resultValue(await ai.rankDocuments!(DEAL, 'NAP'));
  expect(learned.map(({ docId }) => docId)).toEqual(['definition', 'protocol']);
  expect(models).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
  expect(wanted).not.toHaveBeenCalled();
});

it('orders positive hits by score and path with the existing draft and blackline rules', async () => {
  const { ai, add } = setup();
  add(doc('tie-z', 'Zulu.pdf'), ['covenant']);
  add(doc('tie-a', 'Alfa.pdf'), ['covenant']);
  add(doc('strong', 'Covenant register.pdf'), ['covenant']);
  add(doc('march', 'Drafts/2026-03-01/PPA.docx'), ['covenant']);
  add(doc('april', 'Drafts/2026-04-15/PPA.docx'), ['covenant']);
  add(doc('sponsor', 'Drafts/From Sponsor/PPA.docx'), ['Introduction']);
  add(doc('ambiguous', 'Legal/PPA blackline.pdf'), ['covenant']);
  add(doc('secondary-c', 'Covenant side letter blackline.pdf'), ['covenant']);
  add(doc('secondary-b', 'Covenant lease blackline.pdf'), ['covenant']);
  add(doc('secondary-a', 'Covenant guarantee blackline.pdf'), ['covenant']);

  const expected = ['secondary-a', 'secondary-b', 'strong', 'tie-a', 'april', 'march', 'tie-z', 'secondary-c'];
  const rows = resultValue(await ai.rankDocuments!(DEAL, 'covenant'));
  expect(rows.map(({ docId, rank }) => [docId, rank])).toEqual(expected.map((id, index) => [id, index + 1]));
});

it('ranks 1,101 indexed documents without a chat cutoff', async () => {
  const { ai, add } = setup();
  const ids = Array.from({ length: 1101 }, (_, index) => String(index + 1).padStart(4, '0'));
  for (const id of [...ids].reverse()) {
    add(doc(id, `Exhibit ${id}.pdf`), ['covenant']);
  }
  add(doc('permit', 'Permit.pdf'), ['permit']);

  const rows = resultValue(await ai.rankDocuments!(DEAL, 'covenant'));
  expect(rows.map(({ docId, rank }) => [docId, rank])).toEqual(ids.map((id, index) => [id, index + 1]));
});

it('reports a ranking failure and allows the next read to succeed', async () => {
  const { ai, add, docs } = setup();
  add(doc('hit', 'Exhibit A.pdf'), ['covenant']);
  vi.spyOn(docs, 'records').mockImplementationOnce(() => {
    throw new Error('index unavailable');
  });

  expect(await ai.rankDocuments!(DEAL, 'covenant')).toMatchObject({
    ok: false,
    error: { kind: 'failed', message: expect.stringContaining('index unavailable') },
  });
  expect(await ai.rankDocuments!(DEAL, 'covenant')).toEqual(ok([
    { docId: 'hit', name: 'Exhibit A.pdf', folder: 'VDR', rank: 1 },
  ]));
});
