import { expect, it } from 'vitest';
import type { DocRecord } from '../../src/backend/documents';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { ATTACHED } from '../../src/backend/roomPath';
import type { MeaningModel } from '../../src/domain/meaningSearch';
import { fail, ok } from '../../src/domain/result';
import { withEvidenceDocs } from './evidenceDocsKit';
import type { AiDocs } from '../../src/backend/ai';
import { documentNeighbours, neighbourRecords } from '../../src/backend/documentNeighbours';
import { shownPath } from '../../src/backend/roomPath';
import { distinctWordOverlap, searchTerms } from '../../src/domain/words';

function record(docId: string, rel = docId, details: Partial<DocRecord> = {}): DocRecord {
  return { docId, rel, folder: '/room', name: rel.split('/').at(-1)!, hash: docId, size: 1, ...details };
}

function ranking(
  entries: [string, number][],
  serving: MeaningModel | null = 'medium',
): MeaningSearch['rank'] {
  const value = new Map(entries);
  return async (_dealId, _query, ids) => ({
    result: ok(new Map([...value].filter(([id]) => ids.includes(id)))),
    status: { serving, total: ids.length, indexed: value.size, unembedded: ids.length - value.size },
  });
}

type NeighbourDocs = Parameters<typeof withEvidenceDocs>[0];

function forDocs(docs: NeighbourDocs, rank?: MeaningSearch['rank']) {
  return documentNeighbours({
    records: (dealId) => neighbourRecords(withEvidenceDocs(docs), dealId),
    pathOf: () => (rec) => shownPath(rec, 'Attachments'),
    meaning: rank && { rank },
    keywordScores: (_dealId, query, peers) => {
      const terms = new Set(searchTerms(query));
      return new Map(peers.map(({ docId, words }) => [docId, distinctWordOverlap(terms, new Set(words))]));
    },
  });
}

function room(records: DocRecord[], rank?: MeaningSearch['rank']) {
  const roster: Record<string, DocRecord[]> = { deal: records, other: [record('foreign')] };
  const docs: Omit<AiDocs, 'all' | 'goneRecords' | 'onDeal'> = {
    attachedRoom: () => 'Attachments',
    wanted: async () => [],
    records: (dealId) => roster[dealId] ?? [],
  };
  return { ai: forDocs(docs, rank), roster };
}

it('ranks across folders by cosine, then room path and ID, keeping negative scores and excluding self', async () => {
  const subject = record('subject', 'home/subject', { summary: 'Facility', keywords: ['maturity', 'margin'] });
  const ranked = ranking([['subject', 1], ['first', 0.8], ['b', 0], ['a', 0], ['z', 0], ['last', -0.5]]);
  const { ai } = room([
    subject, record('b', 'split/b'), record('a', 'split/b'), record('z', 'split/a'),
    record('first', 'outside/first'), record('last', 'outside/last'),
  ], (dealId, query, ids) => {
    expect(dealId).toBe('deal');
    expect(query).toBe('Facility maturity margin');
    expect(ids).toContain('subject');
    expect(ids).not.toContain('foreign');
    return ranked(dealId, query, ids);
  });
  expect(await ai.neighboursOf('deal', subject, 4)).toEqual(['first', 'z', 'a', 'b']);
  expect(await ai.neighboursOf('deal', subject, 10)).toEqual(['first', 'z', 'a', 'b', 'last']);
});

it.each(['mixed', 'drafts'])('appends all 39 mates from a %s folder without duplicates', async (layout) => {
  const subject = record('subject', 'group/subject', { summary: 'Terms' });
  const mates = Array.from({ length: 39 }, (_, index) => {
    const id = String(index).padStart(2, '0');
    return record(id, layout === 'mixed' ? `group/File ${id}` : `group/Agreement ${id}`);
  });
  const crossFolder = record('cross', 'another/file');
  const otherRoot = record('other-root', 'group/file', { folder: '/elsewhere/room' });
  const { ai } = room(
    [subject, ...[...mates].reverse(), crossFolder, otherRoot],
    ranking([['subject', 1], ['cross', 0.9], ['00', 0.8], ['other-root', 0.7]]),
  );
  expect(await ai.candidatesOf('deal', subject, 2)).toEqual(['cross', ...mates.map(({ docId }) => docId)]);
});

it('uses exact parent identity for root files and groups attachments across installs', async () => {
  const root = record('root');
  const attached = record('attached', 'deal/install-one/attached', { folder: ATTACHED });
  const { ai } = room([
    root, record('root-mate'), record('nested', 'sub/nested'),
    attached, record('attachment-mate', 'deal/install-two/mate', { folder: ATTACHED }),
    record('literal', 'Attachments/literal'),
  ]);
  expect(await ai.candidatesOf('deal', root, 0)).toEqual(['root-mate']);
  expect(await ai.candidatesOf('deal', attached, 0)).toEqual(['attachment-mate']);
});

const missingModel: MeaningSearch['rank'] = async (_dealId, _query, ids) => ({
  result: fail({ kind: 'failed', message: 'Model files missing' }),
  status: { serving: 'medium', total: ids.length, indexed: 2, unembedded: ids.length - 2 },
  missingModel: true,
});

it.each([
  { reason: 'meaning disabled', rank: undefined },
  { reason: 'no serving index', rank: ranking([], null) },
  { reason: 'missing model files', rank: missingModel },
  { reason: 'zero-row subject', rank: ranking([['alphabetical', 1], ['match', -1]]) },
])('uses keyword ranking when $reason', async ({ rank }) => {
  const subject = record('subject', 'home/subject', { summary: 'Maturity', keywords: ['margin'] });
  const { ai } = room([
    subject, record('alphabetical', 'a/first'), record('match', 'z/last', { words: ['maturity', 'margin'] }),
  ], rank);
  expect(await ai.neighboursOf('deal', subject, 1)).toEqual(['match']);
});

it('fills only spare slots with keyword-ranked unembedded peers, even when cosine is negative', async () => {
  const subject = record('subject', 'home/subject', { summary: 'Maturity' });
  const { ai } = room([
    subject, record('embedded'), record('miss', 'first'), record('match', 'last', { words: ['maturity'] }),
  ], ranking([['subject', 1], ['embedded', -0.8]]));
  expect(await ai.neighboursOf('deal', subject, 2)).toEqual(['embedded', 'match']);
});

it('uses document words when description evidence is empty', async () => {
  const subject = record('subject', 'home/subject', { summary: ' ', keywords: [], words: ['amortization'] });
  const { ai } = room([
    subject, record('a'), record('z', 'z', { words: ['amortization'] }),
  ], async (_dealId, query, ids) => {
    expect(query).toBe('amortization');
    return ranking([])('deal', query, ids);
  });
  expect(await ai.neighboursOf('deal', subject, 1)).toEqual(['z']);
});

it('orders by path when no query evidence exists and returns no candidates for a room of one', async () => {
  const subject = record('subject');
  const { ai, roster } = room([subject, record('z'), record('a')], async () => {
    throw new Error('An empty query should not be encoded');
  });
  expect(await ai.neighboursOf('deal', subject, 1)).toEqual(['a']);
  roster.deal = [subject];
  expect(await ai.neighboursOf('deal', subject, 10)).toEqual([]);
});

it('preserves an index failure even when no model is serving', async () => {
  const subject = record('subject', 'subject', { summary: 'Maturity' });
  const { ai } = room([subject, record('peer')], async () => ({
    result: fail({ kind: 'failed', message: 'Index read failed', cause: 'disk read error' }),
    status: { serving: null, total: 2, indexed: 0, unembedded: 2 },
  }));
  await expect(ai.neighboursOf('deal', subject, 10)).rejects.toMatchObject({
    message: 'Index read failed', cause: 'disk read error',
  });
});

it('rereads scope and visibility after ranking and excludes subjects outside the current roster', async () => {
  const subject = record('subject', 'subject', { summary: 'Terms' });
  const records = [subject, record('gone'), record('closed'), record('remaining'), record('unsighted')];
  const ranked = ranking([['subject', 1], ['gone', 0.9], ['closed', 0.8], ['remaining', 0.7]]);
  const ai = forDocs({
    attachedRoom: () => 'Attachments',
    wanted: async () => [],
    records: (id) => id === 'deal' ? records : [],
    sightedForModel: (_id, ids) => new Set(ids.filter((docId) => docId !== 'unsighted')),
    closedPlaceOnPc: () => ({ rel }) => rel === 'closed' ? 'closed folder' : null,
  }, async (dealId, query, ids) => {
    expect(ids).toEqual(['subject', 'gone', 'remaining']);
    records.splice(1, 1);
    return ranked(dealId, query, ids);
  });
  expect(await ai.candidatesOf('deal', subject, 1)).toEqual(['remaining']);
  expect(await ai.candidatesOf('other', subject, 10)).toEqual([]);
});

it('fills spare nearest slots from arrivals visible in the fresh roster', async () => {
  const subject = record('subject', 'subject', { summary: 'Terms' });
  const records = [subject, record('peer', 'other/peer')];
  const ranked = ranking([['subject', 1], ['peer', 0.5]]);
  const { ai } = room(records, (dealId, query, ids) => {
    records.push(record('arrival', 'elsewhere/arrival'));
    return ranked(dealId, query, ids);
  });
  expect(await ai.neighboursOf('deal', subject, 10)).toEqual(['peer', 'arrival']);
});

it('does not count an unscoped copy path as a shared parent', async () => {
  const copy = { folder: '/removed', rel: 'old/file', name: 'file' };
  const subject = record('subject', 'first/subject', { copies: [copy] });
  const peer = record('peer', 'second/peer', { copies: [{ ...copy, rel: 'old/other', name: 'other' }] });
  const { ai } = room([subject, peer]);
  expect(await ai.candidatesOf('deal', subject, 0)).toEqual([]);
});

it('breaks attachment score ties by displayed path rather than install ID', async () => {
  const subject = record('subject', 'subject', { summary: 'Terms' });
  const { ai } = room([
    subject,
    record('z', 'deal/install-a/Z.pdf', { folder: ATTACHED }),
    record('a', 'deal/install-z/A.pdf', { folder: ATTACHED }),
  ], ranking([['subject', 1], ['z', 0.5], ['a', 0.5]]));
  expect(await ai.neighboursOf('deal', subject, 2)).toEqual(['a', 'z']);
});

it('keeps an attached copy eligible when its data-room copy is shut', async () => {
  const subject = record('subject', 'deal/install/subject', { folder: ATTACHED });
  const attached = { folder: ATTACHED, rel: 'deal/install/peer', name: 'peer' };
  const peer = record('peer', 'closed/peer', { copies: [attached] });
  const ai = forDocs({
    attachedRoom: () => 'Attachments',
    wanted: async () => [],
    records: () => [subject, peer],
    closedPlaceOnPc: () => ({ rel }) => rel.startsWith('closed/') ? 'closed' : null,
  });
  expect(await ai.candidatesOf('deal', subject, 0)).toEqual(['peer']);
});

it('collects a peer through its retained place after its primary folder leaves the deal', async () => {
  const subject = record('subject', 'drafts/subject');
  const retained = { folder: '/room', rel: 'drafts/peer', name: 'peer' };
  const peer = record('peer', 'removed/peer', { folder: '/removed', copies: [retained] });
  const ai = forDocs({
    attachedRoom: () => 'Attachments',
    wanted: async () => [],
    records: () => [subject, peer],
    placesOnDeal: () => (record) => record.docId === 'peer' ? [retained] : [record],
  });
  expect(await ai.candidatesOf('deal', subject, 0)).toEqual(['peer']);
});

it('checks closed folders using only the deal’s retained places', async () => {
  const subject = record('subject', 'subject');
  const retained = { folder: '/room', rel: 'closed/peer', name: 'peer' };
  const peer = record('peer', 'open/peer', { folder: '/removed', copies: [retained] });
  const ai = forDocs({
    attachedRoom: () => 'Attachments',
    wanted: async () => [],
    records: () => [subject, peer],
    placesOnDeal: () => (record) => record.docId === 'peer' ? [retained] : [record],
    closedPlaceOnPc: () => ({ rel }) => rel.startsWith('closed/') ? 'closed' : null,
  });
  expect(await ai.neighboursOf('deal', subject, 10)).toEqual([]);
});

it('does not use closed copies as a shared parent when both documents also have open places', async () => {
  const subjectOpen = { folder: '/room', rel: 'first/subject', name: 'subject' };
  const peerOpen = { folder: '/room', rel: 'second/peer', name: 'peer' };
  const subject = record('subject', 'closed/subject', { copies: [subjectOpen] });
  const peer = record('peer', 'closed/peer', { copies: [peerOpen] });
  const ai = forDocs({
    attachedRoom: () => 'Attachments',
    wanted: async () => [],
    records: () => [subject, peer],
    placesOnDeal: () => (record) => [record, ...(record.copies ?? [])],
    closedPlaceOnPc: () => ({ rel }) => rel.startsWith('closed/') ? 'closed' : null,
  });
  expect(await ai.candidatesOf('deal', subject, 0)).toEqual([]);
});
