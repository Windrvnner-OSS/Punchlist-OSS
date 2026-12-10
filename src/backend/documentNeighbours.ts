import { resultValue } from '../domain/result';
import type { AiDocs } from './ai';
import type { DocPlace, DocRecord } from './documents';
import { orderMeaning } from './meaningRanking';
import type { MeaningSearch } from './meaningSearch';
import { sightedRecords } from './modelSourceLoading';
import { ATTACHED, ATTACHED_ROOM, shownFolder } from './roomPath';

interface Options {
  records(dealId: string): DocRecord[];
  pathOf(dealId: string): (record: DocRecord) => string;
  meaning?: Pick<MeaningSearch, 'rank'>;
  keywordScores(dealId: string, query: string, records: DocRecord[]): Map<string, number>;
}

const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
const idOf = ({ docId }: DocRecord) => docId;

type DocumentOrder = (left: DocRecord, right: DocRecord) => number;

export function neighbourRecords(docs: AiDocs, dealId: string, known?: DocRecord[]): DocRecord[] {
  const records = sightedRecords(docs, dealId, known);
  const places = docs.placesOnDeal?.(dealId) ?? recordedPlaces;
  const closed = docs.closedPlaceOnPc?.(dealId);
  return records.flatMap((record) => {
    // Keep only open places, even when a document also has a visible copy elsewhere.
    const [first, ...copies] = places(record).filter((place) =>
      place.folder === ATTACHED || !closed || closed(place) === null);
    return first ? [{ ...record, ...first, copies }] : [];
  });
}

function recordedPlaces(record: DocRecord): DocPlace[] {
  // When only the record is supplied, attachment copies still belong to the deal's app folder.
  return [record, ...(record.copies ?? []).filter(({ folder }) => folder === ATTACHED)];
}

function queryOf(doc: DocRecord): string {
  const description = [doc.summary ?? '', ...(doc.keywords ?? [])].join(' ').trim();
  return description || (doc.words ?? []).join(' ').trim();
}

/** Compare exact parents, not display labels shared by separate roots. Attachments share the deal's app folder. */
function parentKey(place: DocPlace): string {
  return JSON.stringify([place.folder, shownFolder(place, ATTACHED_ROOM)]);
}

function folderMates(subject: DocRecord, peers: DocRecord[], byPath: DocumentOrder): DocRecord[] {
  const parents = new Set([subject, ...(subject.copies ?? [])].map(parentKey));
  return peers.filter((peer) => [peer, ...(peer.copies ?? [])].some((place) => parents.has(parentKey(place))))
    .sort(byPath);
}

async function cosineScores(
  meaning: Options['meaning'], dealId: string, query: string, ids: string[], subject: string,
): Promise<Map<string, number>> {
  if (!meaning || !query) return new Map();
  const ranked = await meaning.rank(dealId, query, ids);
  // Missing model files are an unavailable service, not an index read failure. Rank owns its own retries.
  if (ranked.missingModel) return new Map();
  const scores = resultValue(ranked.result);
  return ranked.status?.serving && scores.has(subject) ? scores : new Map();
}

function nearest(
  options: Options, dealId: string, query: string, peers: DocRecord[], cosine: Map<string, number>,
  k: number, byPath: DocumentOrder,
): DocRecord[] {
  const { scored, tail } = orderMeaning(peers, cosine, idOf, byPath);
  if (!tail.length || scored.length >= k) return scored.slice(0, k);
  // Only peers without a score in this rank compete for the spare slots, including concurrent arrivals.
  const keywords = options.keywordScores(dealId, query, tail);
  tail.sort((left, right) =>
    (keywords.get(right.docId) ?? 0) - (keywords.get(left.docId) ?? 0) || byPath(left, right));
  return [...scored, ...tail.slice(0, k - scored.length)];
}

export function documentNeighbours(options: Options) {
  async function select(dealId: string, doc: DocRecord, k: number, includeFolder: boolean): Promise<string[]> {
    const roster = options.records(dealId);
    const subject = roster.find(({ docId }) => docId === doc.docId);
    if (!subject) return [];
    const ids = [...new Set(roster.map(idOf))];
    const query = queryOf(subject);
    const cosine = k > 0 && ids.length > 1
      ? await cosineScores(options.meaning, dealId, query, ids, subject.docId)
      : new Map<string, number>();
    // Rank awaits the index. Recheck membership and visibility before giving any IDs to the caller.
    const current = new Map(options.records(dealId).map((record) => [record.docId, record]));
    const freshSubject = current.get(subject.docId);
    if (!freshSubject) return [];
    current.delete(subject.docId);
    const peers = [...current.values()];
    const path = options.pathOf(dealId);
    const byPath: DocumentOrder = (left, right) =>
      compare(path(left), path(right)) || compare(left.docId, right.docId);
    const neighbours = k > 0 ? nearest(options, dealId, query, peers, cosine, k, byPath) : [];
    const mates = includeFolder ? folderMates(freshSubject, peers, byPath) : [];
    return [...new Set([...neighbours, ...mates].map(idOf))];
  }

  return {
    neighboursOf: (dealId: string, doc: DocRecord, k: number) => select(dealId, doc, k, false),
    candidatesOf: (dealId: string, doc: DocRecord, k: number) => select(dealId, doc, k, true),
  };
}
