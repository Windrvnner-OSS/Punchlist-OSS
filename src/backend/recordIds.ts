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
export const promptIdsIn = (text: string): string[] =>
  [...new Set([...recordIdsIn(text), ...documentHandlesIn(text)])];

/** whether every permanent id in a model's text is one it was shown */
export const namesOnlyShown = (text: string, shown: readonly string[]): boolean =>
  recordIdsIn(text).every((id) => shown.includes(id));

/** the reply values, each meant to be an id, that are not exactly one of the ids shown (in order, with repeats) */
export const unknownIds = (values: readonly unknown[], shown: readonly string[]): unknown[] =>
  values.filter((value) => typeof value !== 'string' || !shown.includes(value));

/**
 * The sides of a reply's id pairs (`"<id> <id>"`, or the first id alone) that are not exactly shown: the first against
 * `firsts`, each after it against `rests`; a value that is not text is unknown whole (#1162)
 */
export const unknownInPairs = (values: readonly unknown[], firsts: readonly string[], rests: readonly string[]) =>
  values.flatMap((value) => {
    if (typeof value !== 'string') return [value];
    const [first, ...rest] = value.split(' ');
    return [...unknownIds([first], firsts), ...unknownIds(rest, rests)];
  });

/** how much of one offending value a retry quotes back: a reply's own text is never sent back whole (#1665) */
const QUOTED_AT_MOST = 100;

/** a value a reply named, as written and in quotes, cut when long; once each */
const quotedValues = (values: readonly unknown[]): string[] => [...new Set(values.map((value) => {
  const text = JSON.stringify(value) ?? 'undefined';
  return text.length > QUOTED_AT_MOST ? `${text.slice(0, QUOTED_AT_MOST)}…` : text;
}))];

/** most ids a retry lists back as the ones it was given; a longer list is the one already in the prompt (#1665) */
const LISTED_AT_MOST = 20;

/**
 * What a retry tells a model whose reply named things it was not given (#1665): each one as written, once, in
 * quotes, and then which ids it was given, so the retry says what is right as well as what was wrong. The given ids
 * are listed when there are few; a long list is not sent twice, so the retry points to it. False when nothing was
 * named. The quoted values are plain text on one line, not a data block of their own.
 */
export const idsNotGiven = (offenders: readonly unknown[], given: readonly string[]): string | false => {
  const named = quotedValues(offenders);
  if (!named.length) return false;
  const ids = [...new Set(given)];
  const allowed = !ids.length ? 'You were given no ids.'
    : ids.length <= LISTED_AT_MOST ? `The ids you were given are: ${ids.join(', ')}.`
    : 'The ids you were given are the codes on the lines that open and close each item in the request.';
  return `\n\nYour last reply named ${named.join(', ')}, which you were not given. ${allowed} Name only ids you were given.`;
};

/** the values a send-back says were not given, as written, once each: ` (not given: "Q3")`, or nothing (#1665) */
export const notGivenNote = (values: readonly unknown[]): string => {
  const named = quotedValues(values);
  return named.length ? ` (not given: ${named.join(', ')})` : '';
};

/** the retry's reason when `values`, each meant to be an id, hold one that is not exactly one of those shown */
export const unknownValuesReason = (values: readonly unknown[], shown: readonly string[]) =>
  idsNotGiven(unknownIds(values, shown), shown);

/** the retry's reason when a model's text names an id, or `named` holds a value, that is not one of those shown */
export const unshownIdsReason = (text: string, shown: readonly string[], named: readonly unknown[] = []) =>
  idsNotGiven([...recordIdsIn(text).filter((id) => !shown.includes(id)), ...unknownIds(named, shown)], shown);

/** `unshownIdsReason` for a reply whose `pairs` name an id of `firsts`, then ids of `rests` (`unknownInPairs`) */
export const unshownPairsReason = (text: string, shown: readonly string[], pairs: readonly unknown[],
  firsts: readonly string[], rests: readonly string[]) =>
  idsNotGiven([...recordIdsIn(text).filter((id) => !shown.includes(id)), ...unknownInPairs(pairs, firsts, rests)],
    [...shown, ...firsts, ...rests]);

/** a document a prompt shows, of one deal */
type ShownDoc = { dealId: string; rec: DocRecord };

type DocumentRef = { dealId: string; rec: { docId: string } };

/** how a prompt names a document: its docId, or `<deal id>/<doc id>` in a prompt that spans several deals (#1162) */
export const docHandle = (doc: DocumentRef, spansDeals: boolean): string =>
  (spansDeals ? `${doc.dealId}/${doc.rec.docId}` : doc.rec.docId);

function sharedDocumentPaths(records: readonly ShownDoc[], where: (rec: DocRecord, dealId: string) => string) {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const { dealId, rec } of records) {
    const path = where(rec, dealId).toLowerCase();
    if (seen.has(path)) shared.add(path);
    seen.add(path);
  }
  return shared;
}

/** Show a handle when the displayed path alone cannot distinguish the document (#1685). */
export function listedDocumentPath(
  records: () => readonly ShownDoc[],
  where: (rec: DocRecord, dealId: string) => string,
  identify: (doc: DocumentRef) => string,
) {
  let shared: Set<string> | undefined;
  return (path: string, doc: DocumentRef) => {
    shared ??= sharedDocumentPaths(records(), where);
    return shared.has(path.toLowerCase()) ? `${path} (id: ${identify(doc)})` : path;
  };
}

/** the values a reply gives under "doc" or "document", at any depth: the documents its citations name */
export function citedDocs(reply: unknown): unknown[] {
  if (Array.isArray(reply)) return reply.flatMap(citedDocs);
  if (!reply || typeof reply !== 'object') return [];
  return Object.entries(reply).flatMap(([key, value]) =>
    (key === 'doc' || key === 'document' ? [value] : citedDocs(value)));
}

/** the one document these that has this whole path, in any case, a wrapping quote taken off; never a bare name */
function byPath<T extends ShownDoc>(
  said: string, sent: readonly T[], where: (rec: DocRecord, dealId: string) => string,
) {
  const low = said.trim().toLowerCase();
  const bare = low.replace(/^["'`]+|["'`]+$/g, '');
  const matches = (path: string) => sent.filter((x) => where(x.rec, x.dealId).toLowerCase() === path);
  const named = matches(low);
  const found = named.length || bare === low ? named : matches(bare);
  return found.length === 1 ? found[0] : undefined;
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
    const otherIds = shown ? recordIdsIn(text).filter((id) => !id.startsWith('doc_') && !shown.includes(id)) : [];
    const handles = new Set([
      ...(shown ?? []), ...docIds, ...sent.map((doc) => docHandle(doc, spansDeals)), ...goneIds, ...listed,
    ]);
    const unshownDocs = documentHandlesIn(text).filter((handle) => !handles.has(handle));
    const citations = unsentCitations(readJson(text, keys), sent, spansDeals, where, goneIds);
    return idsNotGiven([...otherIds, ...unshownDocs, ...citations], [...handles]);
  };
