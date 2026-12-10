// @vitest-environment node
import { documentDescription } from './documentReplies';
import { markedAgainst } from './comparisonFixture';
import { expect, it, vi } from 'vitest';
import type { DocRecord } from '../../src/backend/documents';
import { control } from '../../src/control';
import { ok, resultValue } from '../../src/domain/result';
import { RANKING_DEAL as DEAL, RANKING_ROOM as ROOM, rankingKit } from './rankingKit';

function doc(docId: string, rel: string): DocRecord {
  return { docId, name: rel.split('/').pop()!, folder: ROOM, rel, hash: docId, size: 1, pages: 1 };
}

it('ranks built-in synonyms and description keywords without expanding initials from paths', async () => {
  const { ai, add, docs, service } = rankingKit();
  const models = vi.spyOn(service, 'models');
  const complete = vi.spyOn(service, 'complete');
  const wanted = vi.spyOn(docs, 'wanted');
  add(doc('supply', 'Contracts/Exhibit A.pdf'), ['Introduction', 'power purchase agreement']);
  add(doc('permit', 'Exhibit B.pdf'), ['permit']);
  add(doc('other-deal', 'Exhibit C.pdf'), ['power purchase agreement'], 'd2');
  add(doc('definition', 'Network Access Protocol (NAP)/Reference.pdf'), ['Introduction']);
  add(doc('protocol', 'Exhibit D.pdf'), ['Introduction', 'network access protocol']);

  expect(await ai.rankDocuments!(DEAL, 'PPA')).toEqual(ok({ items: [
    { docId: 'supply', name: 'Exhibit A.pdf', folder: 'VDR/Contracts', rank: 1 },
  ], meaningIndex: null }));
  const idsFor = async (query: string) =>
    resultValue(await ai.rankDocuments!(DEAL, query)).items.map(({ docId }) => docId);
  expect(await idsFor('NAP')).toEqual(['definition']);
  const described = doc('described', 'Reference.pdf');
  add({ ...described, ...documentDescription('Protocol reference', ['NAP']) }, ['Introduction']);
  expect(await idsFor('NAP')).toEqual(['definition', 'described']);
  expect(models).not.toHaveBeenCalled();
  expect(complete).not.toHaveBeenCalled();
  expect(wanted).not.toHaveBeenCalled();
});

it('orders positive hits by score and path, keeping a family together, with the blackline rules', async () => {
  const { ai, add } = rankingKit();
  add(doc('tie-z', 'Zulu.pdf'), ['covenant']);
  add(doc('tie-a', 'Alfa.pdf'), ['covenant']);
  add(doc('strong', 'Covenant register.pdf'), ['covenant']);
  add({
    ...doc('march', 'Drafts/2026-03-01/PPA.docx'), relations: { same: ['april'], reason: 'Revision' },
  }, ['covenant']);
  add(doc('april', 'Drafts/2026-04-15/PPA.docx'), ['covenant']);
  add(doc('sponsor', 'Drafts/From Sponsor/PPA.docx'), ['Introduction']);
  add({ ...doc('standalone', 'Legal/PPA blackline.pdf'), relations: markedAgainst() }, ['covenant']);
  add({
    ...doc('secondary-c', 'Covenant side letter blackline.pdf'), relations: markedAgainst(),
  }, ['covenant']);
  add({
    ...doc('secondary-b', 'Covenant lease blackline.pdf'), relations: markedAgainst(),
  }, ['covenant']);
  add({
    ...doc('secondary-a', 'Covenant guarantee blackline.pdf'), relations: markedAgainst(),
  }, ['covenant']);

  const expected = [
    'secondary-a', 'secondary-b', 'strong', 'tie-a', 'march', 'april', 'tie-z', 'secondary-c', 'standalone',
  ];
  const rows = resultValue(await ai.rankDocuments!(DEAL, 'covenant')).items;
  expect(rows.map(({ docId, rank }) => [docId, rank])).toEqual(expected.map((id, index) => [id, index + 1]));
});

it('ranks 1,101 indexed documents without a chat cutoff', async () => {
  const { ai, add } = rankingKit();
  const ids = Array.from({ length: 1101 }, (_, index) => String(index + 1).padStart(4, '0'));
  for (const id of [...ids].reverse()) {
    add(doc(id, `Exhibit ${id}.pdf`), ['covenant']);
  }
  add(doc('permit', 'Permit.pdf'), ['permit']);

  const rows = resultValue(await ai.rankDocuments!(DEAL, 'covenant')).items;
  expect(rows.map(({ docId, rank }) => [docId, rank])).toEqual(ids.map((id, index) => [id, index + 1]));
});

it('reports a ranking failure and allows the next read to succeed', async () => {
  const { ai, add, docs } = rankingKit();
  add(doc('hit', 'Exhibit A.pdf'), ['covenant']);
  vi.spyOn(docs, 'records').mockImplementationOnce(() => {
    throw new Error('index unavailable');
  });

  expect(await ai.rankDocuments!(DEAL, 'covenant')).toMatchObject({
    ok: false,
    error: { kind: 'failed', message: expect.stringContaining('index unavailable') },
  });
  expect(await ai.rankDocuments!(DEAL, 'covenant')).toEqual(ok({ items: [
    { docId: 'hit', name: 'Exhibit A.pdf', folder: 'VDR', rank: 1 },
  ], meaningIndex: null }));
});

it('finds a document the index has not read yet by its name, and not by its text', async () => {
  const { ai, add } = rankingKit();
  add(doc('named', 'Covenant Schedule.pdf'), null);
  add(doc('textual', 'Exhibit E.pdf'), ['covenant']);
  add(doc('unread', 'Exhibit F.pdf'), null);

  const ranked = resultValue(await ai.rankDocuments!(DEAL, 'covenant')).items;
  expect(ranked.map(({ docId }) => docId)).toEqual(['named', 'textual']);
});

it('keeps pending PDFs searchable and reorders them when their recorded stage changes', async () => {
  const { ai, add, docs } = rankingKit();
  docs.describe = () => {};
  const pending = [0, 1, 2].map((index) => doc(`pdf-${index}`, `Covenant ${index}.pdf`));
  for (const record of pending) add(record, ['covenant']);
  add(doc('clean', 'Zoning.docx'), ['covenant']);
  const order = async () => resultValue(await ai.rankDocuments!(DEAL, 'covenant')).items.map(({ docId }) => docId);
  expect(await order()).toEqual(['pdf-0', 'pdf-1', 'clean', 'pdf-2']);

  pending[2].undescribed = { tries: control.limits.describeTries, at: '2026-01-01T00:00:00Z' };
  expect(await order()).toEqual(['pdf-0', 'pdf-1', 'pdf-2', 'clean']);
  pending[2].summary = 'Reviewed';
  expect(await order()).toEqual(['pdf-0', 'pdf-1', 'clean', 'pdf-2']);
  pending[2].relationAttempt = pending[2].undescribed;
  expect(await order()).toEqual(['pdf-0', 'pdf-1', 'pdf-2', 'clean']);
  pending[2].relations = markedAgainst();
  expect(await order()).toEqual(['pdf-0', 'pdf-1', 'clean', 'pdf-2']);
});
