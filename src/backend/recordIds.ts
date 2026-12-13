/**
 * The permanent ids a model is shown for questions, findings, documents and checklist items, and the checks that
 * its reply names only ids it was shown (#1105, #1162). Matching is exact: no case folding, no trimming.
 */
import { ULID } from '../domain/model';
import type { DocRecord } from './documents';
import { readJson } from './lenient';

/** a document or checklist item id carries 24 lowercase hex digits after its prefix (docIdFor, itemId) */
const HEX24 = '[0-9a-f]{24}';

// A deal qualifier uses the persisted DealId format (domain/model.ts).
const DOCUMENT_HANDLE = new RegExp(`(?:(?<![\\w-])d_${ULID}/)?\\bdoc_${HEX24}\\b`, 'g');
/** a permanent id as a model may write it back: `q_` or `f_` and a ULID, or `doc_` or `i_` and 24 hex digits */
const RECORD_ID = new RegExp(`\\b(?:(?:q|f)_${ULID}|(?:doc|i)_${HEX24})\\b`, 'g');

/** the permanent ids a model's text names, each once */
export const recordIdsIn = (text: string): string[] => [...new Set(text.match(RECORD_ID) ?? [])];

/** Document IDs as written in prose, keeping the deal qualifier when present. */
export const documentHandlesIn = (text: string): string[] => [...new Set(text.match(DOCUMENT_HANDLE) ?? [])];

/** Record IDs shown in a helper's question, including exact qualified document handles. */
export function promptIdsIn(text: string): string[] {
  const qualified = documentHandlesIn(text).filter((handle) => handle.includes('/'));
  const rest = text.replace(DOCUMENT_HANDLE, (handle) => handle.includes('/') ? ' ' : handle);
  return [...qualified, ...recordIdsIn(rest)];
}

/** whether every permanent id in a model's text is one it was shown */
export function namesOnlyShown(text: string, shown: readonly string[]): boolean {
  const ids = new Set(shown);
  return recordIdsIn(text).every((id) => ids.has(id));
}

/** the reply values that are not exactly one of the ids shown (in order, with repeats) */
function unknownFrom(values: readonly unknown[], shown: ReadonlySet<string>): unknown[] {
  return values.filter((value) => typeof value !== 'string' || !shown.has(value));
}

export const unknownIds = (values: readonly unknown[], shown: readonly string[]): unknown[] =>
  unknownFrom(values, new Set(shown));

/**
 * The sides of a reply's id pairs (`"<id> <id>"`, or the first id alone) that are not exactly shown: the first against
 * `firsts`, each after it against `rests`; a value that is not text is unknown whole (#1162)
 */
export function unknownInPairs(values: readonly unknown[], firsts: readonly string[], rests: readonly string[]) {
  const firstIds = new Set(firsts);
  const restIds = new Set(rests);
  return values.flatMap((value) => {
    if (typeof value !== 'string') return [value];
    const [first, ...rest] = value.split(' ');
    return [...unknownFrom([first], firstIds), ...unknownFrom(rest, restIds)];
  });
}

/** a value a reply named, as written and in quotes, once each: the whole value, so each one stays tellable apart */
const quotedValues = (values: readonly unknown[]): string[] =>
  [...new Set(values.map((value) => oneLineQuote(JSON.stringify(value) ?? 'undefined')))];

/** a quoted value on one line: the two Unicode line separators JSON leaves as they are are written out */
const oneLineQuote = (text: string): string => text.replace(
  /[\u0085\u2028\u2029]/g,
  (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
);

/**
 * What a retry tells a model whose reply named things it was not given (#1665): each one as written, once, in
 * quotes, and that it names only the ids it was shown: those on the lines that open and close each item of the
 * request, which the retry carries again, and those listed beside the documents. False when nothing was named. The
 * quoted values are plain text on one line, not a data block.
 */
export const idsNotGiven = (offenders: readonly unknown[]): string | false => {
  const named = quotedValues(offenders);
  if (!named.length) return false;
  return `\n\nYour last reply named ${named.join(', ')}, which you were not given. `
    + 'Name only the ids you were shown: those on the lines that open and close each item of the request, and '
    + 'those listed beside the documents.';
};

/** the values a send-back says were not given, as written, once each: ` (not given: "Q3")`, or nothing (#1665) */
export const notGivenNote = (values: readonly unknown[]): string => {
  const named = quotedValues(values);
  return named.length ? ` (not given: ${named.join(', ')})` : '';
};

/** the retry's reason when `values`, each meant to be an id, hold one that is not exactly one of those shown */
export const unknownValuesReason = (values: readonly unknown[], shown: readonly string[]) =>
  idsNotGiven(unknownIds(values, shown));

/** the retry's reason when a model's text names an id, or `named` holds a value, that is not one of those shown */
export function unshownIdsReason(text: string, shown: readonly string[], named: readonly unknown[] = []) {
  const ids = new Set(shown);
  return idsNotGiven([...unknownFrom(recordIdsIn(text), ids), ...unknownFrom(named, ids)]);
}

/** `unshownIdsReason` for a reply whose `pairs` name an id of `firsts`, then ids of `rests` (`unknownInPairs`) */
export const unshownPairsReason = (text: string, shown: readonly string[], pairs: readonly unknown[],
  firsts: readonly string[], rests: readonly string[]) =>
  idsNotGiven([...unknownIds(recordIdsIn(text), shown), ...unknownInPairs(pairs, firsts, rests)]);

/** a document a prompt shows, of one deal */
type ShownDoc = { dealId: string; rec: DocRecord };

type DocumentRef = { dealId: string; rec: { docId: string } };

/** how a prompt names a document: its docId, or `<deal id>/<doc id>` in a prompt that spans several deals (#1162) */
export const docHandle = (doc: DocumentRef, spansDeals: boolean): string =>
  (spansDeals ? `${doc.dealId}/${doc.rec.docId}` : doc.rec.docId);

const displayedPathKey = (label: string) => label.toLowerCase();

function sharedDocumentPaths(records: readonly ShownDoc[], where: (rec: DocRecord, dealId: string) => string) {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const { dealId, rec } of records) {
    const path = displayedPathKey(where(rec, dealId));
    if (seen.has(path)) shared.add(path);
    seen.add(path);
  }
  return shared;
}

/** A document's displayed path, with its handle when the path alone cannot distinguish it (#1685). */
export function listedDocumentRef(
  records: () => readonly ShownDoc[],
  where: (rec: DocRecord, dealId: string) => string,
  identify: (doc: DocumentRef) => string,
) {
  let shared: Set<string> | undefined;
  return (path: string, doc: DocumentRef): { path: string; handle?: string } => {
    shared ??= sharedDocumentPaths(records(), where);
    return shared.has(displayedPathKey(path)) ? { path, handle: identify(doc) } : { path };
  };
}

/** A listed document as one text: the path, then `(id: handle)` when it has one. */
export const pathWithHandle = ({ path, handle }: { path: string; handle?: string }) =>
  (handle === undefined ? path : `${path} (id: ${handle})`);

/** The same as a text for plain listings. */
export function listedDocumentPath(
  records: () => readonly ShownDoc[],
  where: (rec: DocRecord, dealId: string) => string,
  identify: (doc: DocumentRef) => string,
) {
  const ref = listedDocumentRef(records, where, identify);
  return (path: string, doc: DocumentRef) => pathWithHandle(ref(path, doc));
}

/** the values a reply gives under "doc" or "document", at any depth: the documents its citations name */
export function citedDocs(reply: unknown): unknown[] {
  if (Array.isArray(reply)) return reply.flatMap(citedDocs);
  if (!reply || typeof reply !== 'object') return [];
  return Object.entries(reply).flatMap(([key, value]) =>
    (key === 'doc' || key === 'document' ? [value] : citedDocs(value)));
}

/** Try the unwrapped label only if the full label matches nothing. */
export function uniqueDisplayedPath<T>(
  records: readonly T[], label: (record: T) => string, exact: string, unwrapped: string,
): T | undefined {
  const exactKey = displayedPathKey(exact);
  const unwrappedKey = displayedPathKey(unwrapped);
  const full: T[] = [];
  const bare: T[] = [];
  for (const record of records) {
    const key = displayedPathKey(label(record));
    if (key === exactKey) full.push(record);
    else if (key === unwrappedKey) bare.push(record);
  }
  const matches = full.length ? full : bare;
  return matches.length === 1 ? matches[0] : undefined;
}

/** Match a citation by its whole displayed path, with optional wrapping quotes. */
function byPath<T extends ShownDoc>(
  said: string, sent: readonly T[], where: (rec: DocRecord, dealId: string) => string,
) {
  const exact = said.trim();
  const unwrapped = exact.replace(/^["'`]+|["'`]+$/g, '');
  return uniqueDisplayedPath(sent, ({ rec, dealId }) => where(rec, dealId), exact, unwrapped);
}

/** which of the documents sent a citation names: by its id, exactly, in either form, or by its whole path */
export function sentAs<T extends ShownDoc>(
  doc: unknown, sent: readonly T[], where: (rec: DocRecord, dealId: string) => string,
) {
  if (typeof doc !== 'string') return undefined;
  const byId = sent.filter((x) => doc === docHandle(x, false) || doc === docHandle(x, true));
  return byId.length === 1 ? byId[0] : byPath(doc, sent, where);
}

/**
 * Citations naming no document the reply was given by exact handle or whole path (#1162).
 * Citations to previously shown documents in `gone` are allowed here and dropped later.
 */
export function unsentCitations(reply: unknown, sent: readonly ShownDoc[], spansDeals: boolean,
  where: (rec: DocRecord, dealId: string) => string, gone: readonly string[] = []): unknown[] {
  const ids = [...sent.map((x) => docHandle(x, spansDeals)), ...gone];
  return citedDocs(reply).filter((doc) =>
    typeof doc !== 'string' || (!ids.includes(doc) && !byPath(doc, sent, where)));
}

/** a document a conversation was shown that is no longer there: its deal and id (agentRun.ts `gone`) */
type GoneDoc = { dealId: string; docId: string };

/**
 * The reason a retry gives (retry.ts; #1665), or false, for a reply its caller cannot use however it reads: its words
 * name a document id it was not sent, or, with `shown`, any other id but those; or a citation names a document it was
 * not given (#1162). `keys`: the fields the reply is read for. `gone`: documents it was shown before that are no longer
 * there, which it may still name. `listed` are handles shown in prose that the reply may mention.
 */
export const docsUnusable = (sent: readonly ShownDoc[], spansDeals: boolean, keys: string[],
  where: (rec: DocRecord, dealId: string) => string, shown?: readonly string[], gone: readonly GoneDoc[] = [],
  listed: readonly string[] = []) =>
  (text: string): string | false => {
    const docIds = [...sent.map((x) => x.rec.docId), ...gone.map((g) => g.docId)];
    const goneIds = gone.map((g) => (spansDeals ? `${g.dealId}/${g.docId}` : g.docId));
    const handles = new Set(shown);
    const otherIds = shown ? recordIdsIn(text).filter((id) => !id.startsWith('doc_') && !handles.has(id)) : [];
    for (const handle of [...docIds, ...sent.map((doc) => docHandle(doc, spansDeals)), ...goneIds, ...listed]) {
      handles.add(handle);
    }
    const unshownDocs = documentHandlesIn(text).filter((handle) => !handles.has(handle));
    const citations = unsentCitations(readJson(text, keys), sent, spansDeals, where, goneIds);
    return idsNotGiven([...otherIds, ...unshownDocs, ...citations]);
  };
