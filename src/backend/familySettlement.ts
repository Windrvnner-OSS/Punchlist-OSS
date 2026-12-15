import { namesMatch } from '../domain/names';
import { distinctWordOverlap, tokens } from '../domain/words';
import { noted } from '../ports/errorNotes';
import type { ChangeList } from './convert';
import type { FamilyDecision } from './families';
import type { Evidence } from './familyEvidence';
import { revisionGroups } from './familyGroups';
import { familyOrder, strongOrders, versionSequence, type VersionOrder } from './familyOrder';
import { candidatePairKey, type MeaningCandidatePair } from './meaningSearch';
import { WORD_OLD, WORD_XML } from './officeText';
import type { WholeDocumentText } from './pageText';

type Pair = MeaningCandidatePair;
type Version = string[];
export type Read = {
  doc: Evidence;
  text: WholeDocumentText | null;
  phrases: Map<string, number>;
  searchable: string;
  words: Set<string>;
  markup: ChangeList | null;
};
export type CheckedPair = readonly [Read, Read];
type Decisions = {
  confirmed?: ReadonlySet<string>;
  excluded?: ReadonlySet<string>;
};

// Fixture values. Task 8 measures false merges, false blocks and template-series agreement.
const PROVISIONAL_RENDITION_AGREEMENT = 0.95;
const PROVISIONAL_RENDITION_PAGE_SHARE = 0.8;
const PROVISIONAL_EXCESS_WORDS = 2;
const PROVISIONAL_COMPARISON_COVERAGE = 0.8;
export const PROVISIONAL_MEANING_AGREEMENT = 0.8;
const PROVISIONAL_WORDS_WITH_MEANING = 0.8;
const PROVISIONAL_WORDS_ONLY = 0.9;
const PROVISIONAL_REVISION_TEXT_AGREEMENT = 0.8;

type Sources = {
  text(docId: string, comparisonPages?: boolean): Promise<WholeDocumentText | null>;
  markup(docId: string): Promise<ChangeList | null>;
};

export function phrasesOf(words: string[]) {
  const phrases = new Map<string, number>();
  // Adjacent words retain sequence and occurrence counts across PDF line and page breaks.
  for (let index = 0; index < words.length; index++) {
    const phrase = index === 0 ? words[index] : words[index - 1] + ' ' + words[index];
    phrases.set(phrase, (phrases.get(phrase) ?? 0) + 1);
  }
  return phrases;
}

async function readEvidence<T>(read: () => Promise<T>, what: string): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    noted(error, what);
    return undefined;
  }
}

function distinctDocuments(evidence: readonly Evidence[]) {
  const hashes = new Set<string>();
  return new Map([...evidence].sort((a, b) => a.docId < b.docId ? -1 : 1).flatMap((doc) => {
    if (hashes.has(doc.hash)) return [];
    hashes.add(doc.hash);
    return [[doc.docId, doc] as const];
  }));
}

export async function readFamilyDocument(doc: Evidence, sources: Sources, includePages: boolean): Promise<Read> {
  const markup = await readEvidence(() => sources.markup(doc.docId), 'reading markup for family evidence');
  const comparisonPages = includePages || !!markup?.complete && markup.passages.some(({ changes }) =>
    changes.some(({ kind }) => kind === 'delete' || kind === 'insert'));
  let text = markup === undefined ? null
    : await readEvidence(() => sources.text(doc.docId, comparisonPages), 'reading text for family evidence') ?? null;
  // #2098 A failed page conversion does not erase the native Word text used to compare clean revisions.
  if (!text && comparisonPages && wordFile(doc) && !doc.tracked && !markup?.tracked && markup !== undefined) {
    text = await readEvidence(() => sources.text(doc.docId, false), 'reading text for family evidence') ?? null;
  }
  const extracted = tokens(text?.text ?? '');
  return {
    doc, text, markup: markup?.complete ? markup : null,
    phrases: phrasesOf(extracted), searchable: ' ' + extracted.join(' ') + ' ', words: new Set(doc.words),
  };
}

/** Only open nominated endpoints retained in the visible evidence snapshot, once per document for the batch. */
export async function readFamilyPairs(
  evidence: readonly Evidence[], pairs: readonly Pair[], sources: Sources,
  pageEvidence: ReadonlySet<string> = new Set(),
): Promise<CheckedPair[]> {
  const byId = distinctDocuments(evidence);
  const reads = new Map<string, Read>();
  async function read(doc: Evidence) {
    const existing = reads.get(doc.docId);
    if (existing) return existing;
    const result = await readFamilyDocument(doc, sources, pageEvidence.has(doc.docId));
    reads.set(doc.docId, result);
    return result;
  }

  const checked = new Map<string, CheckedPair>();
  for (const pair of pairs) {
    const [from, to] = pair;
    const left = byId.get(from);
    const right = byId.get(to);
    const key = candidatePairKey(pair);
    if (left && right && left !== right && !checked.has(key)) checked.set(key, [await read(left), await read(right)]);
  }
  return [...checked.values()];
}

export function textAgreement(left: Read, right: Read) {
  let shared = 0;
  let leftCount = 0;
  let rightCount = 0;
  for (const [phrase, count] of left.phrases) {
    leftCount += count;
    shared += Math.min(count, right.phrases.get(phrase) ?? 0);
  }
  for (const count of right.phrases.values()) rightCount += count;
  return { left: shared / (leftCount || 1), right: shared / (rightCount || 1) };
}

export function matching(left?: string, right?: string) {
  return !!(left?.trim() && right?.trim() && namesMatch(left, right));
}

export function conflicting(left?: string, right?: string) {
  return !!(left?.trim() && right?.trim() && !namesMatch(left, right));
}

export const statedVersion = (doc: Evidence) => doc.stated?.version?.quote;
export const title = (doc: Evidence) => doc.metadata.title;
export const date = (doc: Evidence) => doc.statedDate ?? doc.stated?.date?.quote;
export const wordFile = (doc: Evidence) => WORD_XML.test(doc.name) || WORD_OLD.test(doc.name);
const pdfFile = (doc: Evidence) => doc.extension.toLowerCase() === '.pdf';
export const renditionFormats = (left: Evidence, right: Evidence) =>
  (wordFile(left) && pdfFile(right)) || (pdfFile(left) && wordFile(right));
const idPair = ([left, right]: CheckedPair): Pair => [left.doc.docId, right.doc.docId];

export function hasMarkup({ doc, markup }: Read) {
  return !!(doc.tracked || markup?.tracked || markup?.passages.some(
    ({ changes }) => changes.some(({ kind }) => kind !== 'comment'),
  ));
}

export function nearTotal(agreement: ReturnType<typeof textAgreement>) {
  return Math.min(agreement.left, agreement.right) >= PROVISIONAL_RENDITION_AGREEMENT;
}

export function pageCount({ text, doc }: Read) {
  return text?.pages?.length || doc.pages;
}

export function adversePages(smaller: Read, larger: Read) {
  const small = pageCount(smaller);
  const large = pageCount(larger);
  return !!(small && large && small / large < PROVISIONAL_RENDITION_PAGE_SHARE);
}

function excessWords(larger: Read, smaller: Read) {
  return larger.words.size - smaller.words.size > PROVISIONAL_EXCESS_WORDS
    && distinctWordOverlap(smaller.words, larger.words) === smaller.words.size && smaller.words.size > 0;
}

export function containsSide(draft: Read, text: string) {
  const words = tokens(text);
  return !!words.length && draft.searchable.includes(' ' + words.join(' ') + ' ');
}

function readableSide(candidate: Read, draft: Read) {
  const passages = candidate.markup?.passages ?? [];
  const before = passages.some((passage) => passage.changes.some(
    ({ kind, text }) => kind === 'delete' && (containsSide(draft, passage.before) || containsSide(draft, text)),
  ));
  const after = passages.some((passage) => passage.changes.some(
    ({ kind, text }) => kind === 'insert' && (containsSide(draft, passage.after) || containsSide(draft, text)),
  ));
  if (before || after) return { candidate: candidate.doc.docId, draft: draft.doc.docId, before, after };
}

export function changedPageSubset(candidate: Read, draft: Read) {
  const pages = (read: Read) => read.text?.pages?.map((page) => tokens(page).join(' ')).filter(Boolean);
  const subset = pages(candidate);
  const full = pages(draft);
  if (!subset?.length || !full || subset.length >= full.length) return false;
  let index = 0;
  for (const page of full) {
    if (page === subset[index]) index++;
  }
  return index === subset.length;
}

function comparisonCandidate(candidate: Read, draft: Read, coverage: number, draftCoverage: number, subset: boolean) {
  if (hasMarkup(candidate) && (Math.max(coverage, draftCoverage) >= PROVISIONAL_COMPARISON_COVERAGE ||
    readableSide(candidate, draft))) return true;
  if (subset) return false;
  return (coverage >= PROVISIONAL_COMPARISON_COVERAGE && adversePages(candidate, draft)) ||
    (draftCoverage >= PROVISIONAL_COMPARISON_COVERAGE && excessWords(candidate, draft)) ||
    (draftCoverage >= PROVISIONAL_RENDITION_AGREEMENT && coverage < PROVISIONAL_RENDITION_AGREEMENT);
}

function sameRenditionText(left: Read, right: Read) {
  const text = (read: Read) => read.text?.text.trim().replace(/\s+/gu, ' ');
  return text(left) === text(right);
}

function cleanPair([left, right]: CheckedPair, agreement: ReturnType<typeof textAgreement>, confirmed: boolean) {
  const a = left.doc;
  const b = right.doc;
  // #2098 Pagination may differ, but different terms cannot be the same version.
  if (!renditionFormats(a, b) || !nearTotal(agreement) || !sameRenditionText(left, right)) return false;
  if (hasMarkup(left) || hasMarkup(right)) return false;
  if (adversePages(left, right) || adversePages(right, left) || excessWords(left, right) || excessWords(right, left)
    || changedPageSubset(left, right) || changedPageSubset(right, left)) return false;
  if (conflicting(title(a), title(b)) || conflicting(statedVersion(a), statedVersion(b))
    || conflicting(date(a), date(b))) return false;
  if (confirmed) return true;
  const word = wordFile(a) ? left : right;
  return !!word.markup && (
    matching(statedVersion(a), statedVersion(b)) || matching(date(a), date(b)) ||
    (matching(title(a), title(b)) && matching(a.metadata.author, b.metadata.author))
  );
}

function comparisonSides(pair: CheckedPair, agreement: ReturnType<typeof textAgreement>): Pair[] {
  const [left, right] = pair;
  const [a, b] = idPair(pair);
  const sides: Pair[] = [];
  const leftSubset = changedPageSubset(left, right);
  const rightSubset = changedPageSubset(right, left);
  if (leftSubset || comparisonCandidate(left, right, agreement.left, agreement.right, rightSubset)) sides.push([a, b]);
  if (rightSubset || comparisonCandidate(right, left, agreement.right, agreement.left, leftSubset)) sides.push([b, a]);
  return sides;
}

/** The same guard checks free candidates and identities confirmed in a later bulk slice. */
export function groupRenditions(
  evidence: readonly Evidence[], checked: readonly CheckedPair[], decisions: Decisions = {},
) {
  const comparisons = new Map<string, Pair>();
  const compared = new Set(decisions.excluded);
  const clean: Pair[] = [];
  const pending: Pair[] = [];
  for (const pair of checked) {
    const ids = idPair(pair);
    const agreement = textAgreement(...pair);
    const cleanIdentity = cleanPair(pair, agreement, decisions.confirmed?.has(candidatePairKey(ids)) === true);
    if (cleanIdentity) {
      clean.push(ids);
      continue;
    }
    const sides = comparisonSides(pair, agreement);
    for (const side of sides) {
      comparisons.set(JSON.stringify(side), side);
      compared.add(side[0]);
    }
    if (sides.length) continue;
    if (renditionFormats(pair[0].doc, pair[1].doc) && nearTotal(agreement) && sameRenditionText(...pair)
      && !strongOrders(pair[0].doc, pair[1].doc).length) pending.push(ids);
  }

  // A competing clean match stays unresolved. Each version can have at most one Word and one PDF rendition.
  const degree = new Map<string, number>();
  const eligible = clean.filter((ids) => ids.every((id) => !compared.has(id)));
  for (const ids of eligible) for (const id of ids) degree.set(id, (degree.get(id) ?? 0) + 1);
  const merged = new Map<string, Version>();
  for (const ids of eligible) {
    if (ids.every((id) => degree.get(id) === 1)) {
      const version = [...ids].sort();
      for (const id of ids) merged.set(id, version);
    } else pending.push(ids);
  }
  const versions = [...distinctDocuments(evidence).keys()].filter((id) => !compared.has(id))
    .map((id) => merged.get(id) ?? [id]);
  return { versions: [...new Set(versions)], comparisonPairs: [...comparisons.values()], pending };
}

function revisionWordAgreement([left, right]: CheckedPair) {
  return distinctWordOverlap(left.words, right.words) / Math.max(1, left.words.size, right.words.size);
}

function revisionTextAgrees([left, right]: CheckedPair) {
  if (!left.phrases.size || !right.phrases.size) return false;
  // A shared template can dominate both the top words and the best meaning passage.
  const agreement = textAgreement(left, right);
  return Math.min(agreement.left, agreement.right) >= PROVISIONAL_REVISION_TEXT_AGREEMENT;
}

export function canScoreRevision(pair: CheckedPair) {
  return !pair.some(hasMarkup) && revisionWordAgreement(pair) >= PROVISIONAL_WORDS_WITH_MEANING
    && revisionTextAgrees(pair);
}

function revisionEvidence(
  pair: CheckedPair, key: string, scores: ReadonlyMap<string, number>, modelConfirmed: boolean,
) {
  const score = scores.get(key);
  if (score !== undefined && score < PROVISIONAL_MEANING_AGREEMENT) return false;
  const words = score !== undefined ? PROVISIONAL_WORDS_WITH_MEANING : PROVISIONAL_WORDS_ONLY;
  return revisionWordAgreement(pair) >= words && revisionTextAgrees(pair)
    && (modelConfirmed || statesVersionOrder(pair));
}

// #2098 Template copies and a revision agree in text alike, so code settles a pair on its own only when the two
// documents themselves number their versions; any other pair of lookalikes goes to the model, and code then checks
// the model's answer against the same text evidence.
function statesVersionOrder([left, right]: CheckedPair) {
  return versionSequence(statedVersion(left.doc), statedVersion(right.doc)) !== 0;
}

type Group = {
  versions: Version[];
  latest?: string;
  order?: VersionOrder;
  status: 'family' | 'unclear';
};

export function cleanFamilyDecision(
  versions: readonly Version[], latest?: string, order?: VersionOrder,
): FamilyDecision {
  return {
    versions: versions.map((renditions) => ({ id: renditions[0], renditions, completeness: 'complete' })),
    ...(latest ? { latestVersionId: latest, lastCompleteVersionId: latest } : {}),
    ...(order?.length ? { order } : {}),
  };
}

type RevisionGroup = {
  edges: (readonly CheckedPair[])[];
  positive: ReadonlySet<string>;
  confirmed?: ReadonlySet<string>;
  order: ReturnType<typeof familyOrder>;
};

export function settle({ edges, positive, confirmed, order }: RevisionGroup): Group['status'] {
  if (order.conflict) return 'unclear';
  for (const pairs of edges) {
    if (!pairs.some((pair) => positive.has(candidatePairKey(idPair(pair))))) return 'unclear';
    for (const [a, b] of pairs) {
      if (conflicting(title(a.doc), title(b.doc))) return 'unclear';
      const first = statedVersion(a.doc);
      const second = statedVersion(b.doc);
      // #2098 Labels that name no order leave the pair to the model; its confirmation settles it.
      const modelConfirmed = confirmed?.has(candidatePairKey(idPair([a, b]))) === true;
      if (conflicting(first, second) && !versionSequence(first, second) && !modelConfirmed) return 'unclear';
    }
  }
  return 'family';
}

function settleGroup(
  ids: readonly string[], versions: ReadonlyMap<string, Version>, edges: ReadonlyMap<string, CheckedPair[]>,
  byId: ReadonlyMap<string, Evidence>, positive: ReadonlySet<string>, confirmed?: ReadonlySet<string>,
): Group {
  const members = ids.map((id) => versions.get(id)!);
  const groupEdges = ids.flatMap((left, index) =>
    ids.slice(index + 1).map((right) => edges.get(candidatePairKey([left, right])) ?? []),
  );
  const witnesses = groupEdges.flat().map(([a, b]) => [a.doc, b.doc] as const);
  const order = familyOrder(members, witnesses, byId);
  const status = settle({ edges: groupEdges, positive, confirmed, order });
  if (status === 'unclear') return { versions: members, status };
  return { versions: members, status, latest: order.latest, order: order.order };
}

// #2098 A failed read cannot join a revision clique .
export const readablePairs = (pairs: readonly CheckedPair[]) =>
  pairs.filter((pair) => pair.every(({ phrases }) => phrases.size));

export function settleFamilies(
  evidence: readonly Evidence[], pairs: readonly CheckedPair[], scores: ReadonlyMap<string, number>,
  decisions?: Decisions,
) {
  const checked = readablePairs(pairs);
  const grouped = groupRenditions(evidence, checked, decisions);
  const byId = distinctDocuments(evidence);
  const versionsByRendition = new Map(grouped.versions.flatMap((ids) => ids.map((id) => [id, ids[0]] as const)));
  const versions = new Map(grouped.versions.map((ids) => [ids[0], ids]));
  const nominated = checked.map(idPair);
  const pending = new Set(grouped.pending.map(candidatePairKey));
  const positive = new Set<string>();
  const edges = new Map<string, CheckedPair[]>();
  for (const pair of checked) {
    const ids = idPair(pair);
    const [left, right] = ids.map((id) => versionsByRendition.get(id));
    if (!left || !right || left === right) continue;
    const key = candidatePairKey(ids);
    const versionKey = candidatePairKey([left, right]);
    const witnesses = edges.get(versionKey) ?? [];
    witnesses.push(pair);
    edges.set(versionKey, witnesses);
    if (!pending.has(key) && revisionEvidence(pair, key, scores, !!decisions?.confirmed?.has(key))) {
      positive.add(key);
    }
  }
  const checkGroup = (ids: string[]) => settleGroup(ids, versions, edges, byId, positive, decisions?.confirmed);
  const groups = revisionGroups(nominated, grouped.versions).map(checkGroup);
  // #2098 An unchecked or rejected neighbor cannot undo a revision edge with independent evidence.
  const verified = groups.every(({ status }) => status === 'family') ? groups
    : revisionGroups(nominated.filter((pair) => positive.has(candidatePairKey(pair))), grouped.versions)
      .map(checkGroup);
  const decisionsForGroups = verified.filter(({ status }) => status === 'family')
    .map(({ versions, latest, order }) => cleanFamilyDecision(versions, latest, order));
  const groupedIds = new Set(decisionsForGroups.flatMap(({ versions }) => versions.map(({ id }) => id)));
  const renditionDecisions = grouped.versions.filter((ids) => ids.length > 1 && !groupedIds.has(ids[0]))
    .map((ids) => cleanFamilyDecision([ids], ids[0]));
  return { ...grouped, groups, decisions: [...decisionsForGroups, ...renditionDecisions] };
}

export function removeOverlaps(families: readonly FamilyDecision[]) {
  const members = families.map(({ versions }) => versions.flatMap(({ renditions }) => renditions));
  const counts = new Map<string, number>();
  for (const id of members.flat()) counts.set(id, (counts.get(id) ?? 0) + 1);
  return families.filter((_, index) => members[index].every((id) => counts.get(id) === 1));
}

export function mergeDecisions(proven: readonly FamilyDecision[], proposed: readonly FamilyDecision[]) {
  const renditions = proven.filter(({ versions }) => versions.length === 1).flatMap(({ versions }) => versions);
  const accepted = proposed.filter(({ versions }) => {
    const picked = new Set(versions.flatMap((version) => version.renditions));
    return renditions.every((version) => !version.renditions.some((id) => picked.has(id))
      || versions.some((choice) => choice.renditions.length === version.renditions.length
        && version.renditions.every((id) => choice.renditions.includes(id))));
  });
  const picked = new Set(accepted.flatMap(({ versions }) => versions.flatMap((version) => version.renditions)));
  const kept = proven.filter(({ versions }) =>
    versions.every(({ renditions }) => !renditions.some((id) => picked.has(id))));
  return removeOverlaps([...kept, ...accepted]);
}
