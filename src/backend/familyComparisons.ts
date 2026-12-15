/**
 * #2098 Recognition uses only checked evidence to identify a comparison, its original and its clean side.
 * A missing read leaves its comparisons pending while other checked pairs settle.
 * Promotion lets a comparison back latest only when it is the sole copy of the newest version.
 * Resolution chooses a readable rendition on this PC in blacklines.ts. Neither step can erase recognition.
 */
import { distinctWordOverlap, tokens } from '../domain/words';
import type { StoredComparison } from './familyJournal';
import type { FamilyDecision, FamilyVersion } from './families';
import { strongOrders, writtenOrders } from './familyOrder';
import { changesText, sideHolds } from './familyPassages';
import {
  adversePages, changedPageSubset, conflicting, containsSide, date, groupRenditions, hasMarkup, matching, nearTotal,
  pageCount, phrasesOf, readFamilyPairs, renditionFormats, statedVersion, textAgreement, title, wordFile,
  type CheckedPair, type Read,
} from './familySettlement';
import type { ComparisonProposal } from './familySlices';

// Task 8 measures containment and relative page share against excerpts and complete comparisons.
const PROVISIONAL_SIDE_COVERAGE = 0.8;
const PROVISIONAL_CHANGED_PAGE_SHARE = 0.5;

type Scope = ComparisonProposal['scope'];
export type CheckedComparison = {
  read: Read;
  signature: string;
  scope: Scope;
  original: string | null;
  clean: string | null;
  mayBackLatest: boolean;
};
type Grouped = Pick<ReturnType<typeof groupRenditions>, 'versions'>;
type Versions = ReadonlyMap<string, string>;

const id = (read: Read) => read.doc.docId;
const older = (left: Read, right: Read) => {
  const orders = strongOrders(left.doc, right.doc);
  return orders.length > 0 && orders.every((order) => order < 0);
};
const propertiesAgree = (left: Read, right: Read) =>
  matching(title(left.doc), title(right.doc)) && matching(left.doc.metadata.author, right.doc.metadata.author);

function conflicts(left: Pick<Read, 'doc'>, right: Read) {
  return strongOrders(left.doc, right.doc).length > 0 || conflicting(title(left.doc), title(right.doc))
    || conflicting(statedVersion(left.doc), statedVersion(right.doc)) || conflicting(date(left.doc), date(right.doc));
}

function passages(read: Read) {
  return (read.markup?.passages ?? []).flatMap(({ before, after, changes }) =>
    changes.some(({ kind, text }) => (kind === 'delete' || kind === 'insert') && tokens(text).length)
    && changesText(before, after) ? [[before, after] as const] : []);
}

function signature(read: Read) {
  return JSON.stringify(passages(read).map((sides) => JSON.stringify(sides.map(tokens))).sort());
}

function changedOriginalPages(candidate: Read, original: Read) {
  const current = candidate.text?.pages?.map((page) => tokens(page).join(' '));
  const older = original.text?.pages?.map((page) => tokens(page).join(' '));
  if (!current?.length || !older?.length) return [];
  const matched = current.map((page) => {
    let prior = ' ' + page + ' ';
    for (const [before, after] of passages(candidate)) {
      // A whole inserted or deleted paragraph leaves no later text to find in the page.
      if (!tokens(after).length) continue;
      prior = prior.replace(' ' + tokens(after).join(' ') + ' ', ' ' + tokens(before).join(' ') + ' ');
    }
    if (prior.trim() === page) return [];
    return older.flatMap((text, index) => text === prior.trim() ? [index + 1] : []);
  });
  return matched.every((pages) => pages.length === 1) ? matched.flat() : [];
}

function scopeAgainst(candidate: Read, draft: Read, before: boolean): Scope | undefined {
  const count = pageCount(candidate);
  const full = pageCount(draft);
  if (!count || !full) return;
  if (count / full <= PROVISIONAL_CHANGED_PAGE_SHARE) {
    if (changedPageSubset(candidate, draft)) return 'partial';
    if (before && changedOriginalPages(candidate, draft).length) return 'partial';
    return;
  }
  if (adversePages(candidate, draft) || adversePages(draft, candidate)) return;
  const { right } = textAgreement(candidate, draft);
  const overlap = distinctWordOverlap(candidate.words, draft.words);
  if (right >= PROVISIONAL_SIDE_COVERAGE && overlap >= draft.words.size * PROVISIONAL_SIDE_COVERAGE) return 'full';
}

function keepsOriginalContext(original: string, later: string) {
  return (' ' + tokens(later).join(' ') + ' ').includes(' ' + tokens(original).join(' ') + ' ');
}

function bySide(candidate: Read, neighbors: readonly Read[], versions: Versions, before: boolean) {
  const sides = new Map<string, { read: Read; scope: Scope }>();
  const conflictingScopes = new Set<string>();
  for (const read of neighbors) {
    const version = versions.get(id(read));
    if (!version || conflicting(title(candidate.doc), title(read.doc))) continue;
    const matches = before ? older(read, candidate) : !conflicts(read, candidate);
    if (!matches || !passages(candidate).every(([original, later]) =>
      (before ? sideHolds(read, original, later) : sideHolds(read, later, original))
      && (before ? !containsSide(read, later)
        : !containsSide(read, original) || keepsOriginalContext(original, later)))) continue;
    const scope = scopeAgainst(candidate, read, before);
    if (!scope) continue;
    const previous = sides.get(version);
    if (previous && previous.scope !== scope) conflictingScopes.add(version);
    sides.set(version, { read, scope });
  }
  return [...sides].filter(([version]) => !conflictingScopes.has(version));
}

function ambiguousClean(candidate: Read, neighbors: readonly Read[], comparisonIds: ReadonlySet<string>) {
  return neighbors.some((other) => !comparisonIds.has(id(other)) && !hasMarkup(other) && !older(other, candidate)
    && !older(candidate, other) && !conflicts(candidate, other)
    && (textAgreement(candidate, other).left >= PROVISIONAL_SIDE_COVERAGE
      || passages(candidate).some(([, after]) => containsSide(other, after))));
}

function scopeWithoutDraft(candidate: Read, neighbors: readonly Read[]) {
  const related = neighbors.filter((other) => hasMarkup(other) && signature(candidate) === signature(other)
    && !conflicts(candidate, other));
  if (related.some((other) => changedPageSubset(candidate, other))) return 'partial';
  if (related.some((other) => changedPageSubset(other, candidate))) return 'full';
}

function fromMarkup(
  candidate: Read, neighbors: readonly Read[], versions: Versions, comparisonIds: ReadonlySet<string>,
): CheckedComparison | undefined {
  if (!wordFile(candidate.doc) || !passages(candidate).length) return;
  if (!passages(candidate).every(([before, after]) => sideHolds(candidate, after, before))) return;
  const early = bySide(candidate, neighbors, versions, true);
  const late = bySide(candidate, neighbors, versions, false);
  if (early.length > 1 || late.length > 1) return;
  const [original, before] = early[0] ?? [null, undefined];
  const [clean, after] = late[0] ?? [null, undefined];
  if (before && after && (before.scope !== after.scope || !older(before.read, after.read))) return;
  const scope = after?.scope ?? before?.scope ?? scopeWithoutDraft(candidate, neighbors);
  if (!scope) return;
  return {
    read: candidate, scope, signature: signature(candidate), original, clean,
    mayBackLatest: !!original && !clean && !ambiguousClean(candidate, neighbors, comparisonIds)
      && !!candidate.markup?.passages.some(({ changes }) =>
        changes.some(({ kind, text }) => kind === 'insert' && containsSide(candidate, text))),
  };
}

function laterText(read: Read, witness: Read): Read {
  let text = read.searchable;
  for (const [before] of passages(witness)) {
    if (tokens(before).length) text = text.replace(' ' + tokens(before).join(' ') + ' ', ' ');
  }
  return { ...read, phrases: phrasesOf(tokens(text)) };
}

function matchingRendition(first: Read, other: Read) {
  return renditionFormats(first.doc, other.doc) && !conflicts(first, other)
    && !!pageCount(first) && !!pageCount(other) && !adversePages(first, other) && !adversePages(other, first)
    && !changedPageSubset(first, other) && !changedPageSubset(other, first)
    && nearTotal(textAgreement(laterText(first, first), laterText(other, first)))
    && passages(first).every(([before, after]) =>
      // #2098 A whole inserted paragraph leaves nothing to tell a copy of the comparison from the clean later draft.
      tokens(before).length > 0 && containsSide(other, before) && sideHolds(other, after, before));
}

function changedDraftPages(original: Read, clean: Read) {
  const pages = (read: Read) => (read.text?.pages ?? []).map((page) => tokens(page).join(' ')).filter(Boolean);
  const before = new Set(pages(original));
  const after = new Set(pages(clean));
  const removed = [...before].filter((page) => !after.has(page));
  const inserted = [...after].filter((page) => !before.has(page));
  return { removed, inserted, shared: [...before].filter((page) => after.has(page)) };
}

function pdfSides(candidate: Read, clean: Read, original: Read) {
  return propertiesAgree(candidate, clean) && propertiesAgree(candidate, original)
    && !conflicts(candidate, clean) && older(original, clean);
}

function pdfScope(candidate: Read, clean: Read, original: Read): Scope | undefined {
  if (!pdfSides(candidate, clean, original)) return;
  const { removed, inserted, shared } = changedDraftPages(original, clean);
  if (!removed.length || !inserted.length || !candidate.text?.pages?.length) return;
  const pages = candidate.text.pages.map((page) => ' ' + tokens(page).join(' ') + ' ');
  const contains = (page: string, fragment: string) => page.includes(' ' + fragment + ' ');
  const changed = pages.filter((page) =>
    removed.some((text) => contains(page, text)) && inserted.some((text) => contains(page, text)));
  const covers = (fragments: string[]) => fragments.every((text) => changed.some((page) => contains(page, text)));
  if (!covers(removed) || !covers(inserted)) return;
  if (scopeAgainst(candidate, clean, false) === 'full' && scopeAgainst(candidate, original, false) === 'full'
    && pages.every((page) => changed.includes(page) || shared.some((text) => page === ' ' + text + ' '))) {
    return 'full';
  }
  const full = pageCount(clean);
  if (full && pages.length / full <= PROVISIONAL_CHANGED_PAGE_SHARE && changed.length === pages.length) {
    return 'partial';
  }
}

function fromPdf(candidate: Read, neighbors: readonly Read[], versions: Versions): CheckedComparison | undefined {
  if (candidate.doc.extension.toLowerCase() !== '.pdf' || !candidate.text?.pages?.length
    || !propertiesAgree(candidate, candidate)) return;
  const hits = new Map<string, CheckedComparison>();
  const drafts = neighbors.filter((read) => versions.has(id(read)));
  for (const clean of drafts) {
    for (const original of drafts) {
      const scope = pdfScope(candidate, clean, original);
      if (!scope) continue;
      const sides = { original: versions.get(id(original))!, clean: versions.get(id(clean))! };
      hits.set(JSON.stringify({ ...sides, scope }), {
        ...sides, scope, read: candidate, signature: '', mayBackLatest: false,
      });
    }
  }
  if (hits.size === 1) return hits.values().next().value;
}

function neighborsOf(checked: readonly CheckedPair[]) {
  const neighbors = new Map<Read, Read[]>();
  for (const [left, right] of checked) {
    for (const [read, other] of [[left, right], [right, left]]) {
      const list = neighbors.get(read) ?? [];
      list.push(other);
      neighbors.set(read, list);
    }
  }
  return neighbors;
}

export function checkComparisons(checked: readonly CheckedPair[], grouped: Grouped) {
  const neighbors = neighborsOf(checked);
  const marked = new Set([...neighbors.keys()].filter(hasMarkup).map(id));
  const versions = new Map(grouped.versions.flatMap((ids) => ids.filter((docId) => !marked.has(docId))
    .map((docId) => [docId, ids[0]] as const)));
  for (const [read, others] of neighbors) {
    if (others.some((other) => hasMarkup(other) && passages(other).length
      && matchingRendition(other, read))) {
      marked.add(id(read));
      versions.delete(id(read));
    }
  }
  const comparisons = [...neighbors].flatMap(([read, others]) => fromMarkup(read, others, versions, marked) ?? []);
  const pdfs = [...neighbors].flatMap(([read, others]) => fromPdf(read, others, versions) ?? []);
  const alternatives = new Map<Read, CheckedComparison[]>();
  for (const comparison of comparisons) {
    for (const other of neighbors.get(comparison.read) ?? []) {
      if (!matchingRendition(comparison.read, other) || hasMarkup(other)) continue;
      const matches = alternatives.get(other) ?? [];
      matches.push(comparison);
      alternatives.set(other, matches);
    }
  }
  for (const [read, matches] of alternatives) {
    const first = matches[0];
    if (matches.every(({ original, clean, scope }) =>
      original === first.original && clean === first.clean && scope === first.scope)) {
      comparisons.push({ ...first, read });
    }
  }
  const verified = new Set(comparisons.map(({ read }) => id(read)));
  return { comparisons: [...comparisons, ...pdfs.filter(({ read }) => !verified.has(id(read)))], marked };
}

// #2098: One pair nominates the comparison. Check every neighbor that fromPdf can use as a side.
export function unresolvedComparisonPairs(
  pairs: Parameters<typeof readFamilyPairs>[1], candidates: ReadonlySet<string>,
) {
  const nominated: [string, string][] = [];
  for (const [left, right] of pairs) {
    if (candidates.has(left)) nominated.push([left, right]);
    if (candidates.has(right)) nominated.push([right, left]);
  }
  return nominated;
}

// #2098 An excerpt can have one clean side. Its native text can identify the need for page coverage.
// A changed-pages comparison is checked against its older original too, whose version differs.
function possiblePartialScope(candidate: Read, draft: Read) {
  const count = pageCount(candidate);
  const full = pageCount(draft);
  return !!count && !!full && count / full <= PROVISIONAL_CHANGED_PAGE_SHARE
    && propertiesAgree(candidate, draft) && (!conflicts(candidate, draft) || older(draft, candidate));
}

function pagesNeeded(candidate: Read, drafts: readonly Read[]) {
  const missing = new Set<string>();
  const isPdf = candidate.doc.extension.toLowerCase() === '.pdf';
  for (const draft of drafts) {
    // #2098 Only a PDF can be a rendition of a clean pair; a Word file needs pages only as a changed-pages excerpt.
    const needsPages = possiblePartialScope(candidate, draft)
      || isPdf && drafts.some((other) => pdfSides(candidate, draft, other) || pdfSides(candidate, other, draft));
    if (!needsPages) continue;
    if (!candidate.text?.pages) missing.add(id(candidate));
    if (wordFile(draft.doc) && !draft.text?.pages) missing.add(id(draft));
  }
  return missing;
}

// #2098 A page read can hold a possible PDF attachment while its clean drafts settle as usual.
export function missingComparisonPages(checked: readonly CheckedPair[], candidates: ReadonlySet<string>) {
  const missing = new Map<string, Set<string>>();
  for (const [candidate, neighbors] of neighborsOf(checked)) {
    if (!candidates.has(id(candidate))) continue;
    const required = pagesNeeded(candidate, neighbors.filter((draft) => !hasMarkup(draft)));
    if (required.size) missing.set(id(candidate), required);
  }
  return missing;
}

// #2098: A page subset may be an excerpt. Require a proposal, matching properties and one containing version.
export function partialAttachments(checked: readonly CheckedPair[], grouped: Grouped): CheckedComparison[] {
  const versions = new Map(grouped.versions.flatMap((ids) => ids.map((member) => [member, ids[0]] as const)));
  const attachments: CheckedComparison[] = [];
  for (const [read, neighbors] of neighborsOf(checked)) {
    if (read.doc.extension.toLowerCase() !== '.pdf' || hasMarkup(read) || versions.has(id(read))) continue;
    const containing = new Set<string>();
    let clean: string | undefined;
    for (const draft of neighbors) {
      const version = versions.get(id(draft));
      if (!version || hasMarkup(draft) || scopeAgainst(read, draft, false) !== 'partial') continue;
      containing.add(version);
      if (!conflicts(read, draft) && propertiesAgree(read, draft)) clean = version;
    }
    if (!clean || containing.size !== 1) continue;
    attachments.push({
      read, scope: 'partial', original: null, clean, signature: '', mayBackLatest: false,
    });
  }
  return attachments;
}

function priorFamily(families: readonly FamilyDecision[], original: string) {
  return families.find(({ versions }) => versions.some(({ id }) => id === original))
    ?? { versions: [{ id: original, renditions: [original], completeness: 'complete' as const }] };
}

function scopeOrder(left: CheckedComparison, right: CheckedComparison) {
  return Number(left.scope === 'partial') - Number(right.scope === 'partial')
    || Number(wordFile(right.read.doc)) - Number(wordFile(left.read.doc));
}

function newerThanFamily(
  candidate: CheckedComparison, family: FamilyDecision, reads: ReadonlyMap<string, Read>,
) {
  return family.versions.every(({ renditions }) => renditions.some((docId) => {
    const earlier = reads.get(docId);
    return earlier && older(earlier, candidate.read)
      && writtenOrders(earlier.doc, candidate.read.doc).some((order) => order < 0);
  }));
}

function backedFamily(
  group: CheckedComparison[], family: FamilyDecision, reads: ReadonlyMap<string, Read>,
): FamilyDecision | undefined {
  const first = group[0];
  const copies = group.filter(({ scope }) => scope === first.scope);
  const [renditions] = comparisonCopies(copies);
  if (renditions.some((comparison) => !newerThanFamily(comparison, family, reads))) return;
  const version: FamilyVersion = {
    id: id(first.read), renditions: renditions.map(({ read }) => id(read)),
    completeness: first.scope === 'full' ? 'complete' : 'partial',
    backing: { scope: first.scope, original: first.original },
    attachments: [],
  };
  const originalRead = first.original ? reads.get(first.original) : undefined;
  if (first.scope === 'partial' && originalRead) {
    const covered = changedOriginalPages(first.read, originalRead);
    if (covered.length) version.backing!.originalPages = covered;
  }
  const attachments = group.map(({ read }) => id(read));
  // #1801: Each existing version was checked against the new latest above.
  const order = [...family.order ?? [], ...family.versions.map(({ id }) => [id, version.id] as const)];
  return {
    versions: [...family.versions, version], order, latestVersionId: version.id, attachments,
    lastCompleteVersionId: first.scope === 'full' ? version.id
      : family.lastCompleteVersionId ?? first.original ?? undefined,
  };
}

function sameFamily(families: readonly FamilyDecision[], original: string, clean: string) {
  return families.some(({ versions }) => versions.some(({ id }) => id === original)
    && versions.some(({ id }) => id === clean));
}

function attach(families: FamilyDecision[], { original, clean }: CheckedComparison, candidate: string) {
  const anchor = original ?? clean!;
  const family = priorFamily(families, anchor);
  const ordered = [...family.versions];
  const before = ordered.findIndex(({ id }) => id === original);
  const after = ordered.findIndex(({ id }) => id === clean);
  if (after >= 0 && before > after) ordered.splice(after, 0, ...ordered.splice(before, 1));
  const versions = ordered.map((version) => version.id === anchor
    ? { ...version, attachments: [...version.attachments ?? [], candidate] } : version);
  replaceFamily(families, family, { ...family, versions });
}

function replaceFamily(families: FamilyDecision[], prior: FamilyDecision, next: FamilyDecision) {
  const index = families.indexOf(prior);
  if (index < 0) families.push(next);
  else families[index] = next;
}

// #2098 Each Word comparison can take one checked PDF rendition. Extra files remain attached.
function comparisonCopies(group: CheckedComparison[]) {
  const copies: CheckedComparison[][] = [];
  for (const comparison of group) {
    const match = !wordFile(comparison.read.doc) && copies.find(([first, second]) =>
      !second && wordFile(first.read.doc) && matchingRendition(first.read, comparison.read));
    if (match) match.push(comparison);
    else copies.push([comparison]);
  }
  return copies;
}

export function applyComparisons(
  compared: readonly CheckedComparison[], decisions: readonly FamilyDecision[], checked: readonly CheckedPair[],
  unread: readonly Read['doc'][] = [],
) {
  const families = [...decisions];
  const accepted: CheckedComparison[] = [];
  const reads = new Map(checked.flat().map((read) => [id(read), read]));
  const backing = new Map<string, CheckedComparison[]>();
  for (const record of [...compared].sort(scopeOrder)) {
    const { read, original, clean, mayBackLatest } = record;
    if (original && clean && !sameFamily(decisions, original, clean)) continue;
    accepted.push(record);
    if (original || clean) attach(families, record, id(read));
    // #2098 An unread possible clean side blocks only the claim that no clean version exists.
    if (original && !clean && mayBackLatest && !unread.some((doc) => !doc.tracked && !conflicts({ doc }, read))) {
      const group = backing.get(original) ?? [];
      group.push(record);
      backing.set(original, group);
    }
  }
  for (const [original, group] of backing) {
    if (new Set(group.map(({ signature }) => signature)).size !== 1) continue;
    const prior = priorFamily(families, original);
    if (prior.versions.some(({ backing }) => backing)) continue;
    const family = backedFamily(group, prior, reads);
    if (!family) continue;
    replaceFamily(families, prior, family);
  }
  return { families, comparisons: storedScopes(accepted) };
}

function storedScopes(accepted: readonly CheckedComparison[]): StoredComparison[] {
  const grouped = new Map<string, CheckedComparison[]>();
  const standalone = new Map<string, StoredComparison[]>();
  for (const comparison of accepted) {
    const { scope, original, clean, signature } = comparison;
    const key = JSON.stringify([scope, original, clean, signature]);
    const group = grouped.get(key) ?? [];
    group.push(comparison);
    grouped.set(key, group);
  }
  const records: StoredComparison[] = [];
  for (const group of grouped.values()) {
    const { scope, original, clean, signature } = group[0];
    for (const [first, other] of comparisonCopies(group)) {
      const candidate = id(first.read);
      const record: StoredComparison = { candidate, scope, original, clean };
      if (other) record.renditions = [candidate, id(other.read)];
      records.push(record);
      if (original || clean || !signature) continue;
      const scopes = standalone.get(signature) ?? [];
      scopes.push(record);
      standalone.set(signature, scopes);
    }
  }
  for (const scopes of standalone.values()) {
    if (!scopes.some(({ scope }) => scope !== scopes[0].scope)) continue;
    for (const scope of scopes) scope.bundle = scopes[0].candidate;
  }
  return records;
}

export async function checkAttachments(
  sources: Parameters<typeof readFamilyPairs>[2],
  component: { evidence: Read['doc'][]; pairs: Parameters<typeof readFamilyPairs>[1] },
  previous: readonly CheckedPair[], proposals: ComparisonProposal[],
) {
  const ids = new Set(proposals.flatMap(({ candidate, original, clean }) => [candidate, original, clean]));
  const pairs = component.pairs.filter(([a, b]) => ids.has(a) || ids.has(b));
  const checked = await readFamilyPairs(component.evidence, pairs, sources, new Set(pairs.flat()));
  const failed = new Set(checked.flat().filter(({ text }) => !text?.pages).map(({ doc }) => doc.docId));
  const prior = new Map(previous.flat().map((read) => [read.doc.docId, read]));
  const available = checked.map(([left, right]) => [
    left.text?.pages ? left : prior.get(left.doc.docId)!, right.text?.pages ? right : prior.get(right.doc.docId)!,
  ] as const);
  const grouped = groupRenditions(component.evidence, available);
  const { comparisons, marked } = checkComparisons(available, grouped);
  const candidates = partialAttachments(available, grouped).filter(({ read }) => !marked.has(read.doc.docId));
  const attachments = proposals.flatMap(({ candidate, scope, original, clean }) => {
    if ([candidate, original, clean].some((id) => id && failed.has(id))) {
      return [];
    }
    const record = [...comparisons, ...candidates].find(({ read }) => read.doc.docId === candidate);
    if (!record || record.scope !== scope || record.original !== original || record.clean !== clean) {
      throw new Error('Comparison proposal lacks checked evidence');
    }
    return record;
  });
  return attachments;
}
