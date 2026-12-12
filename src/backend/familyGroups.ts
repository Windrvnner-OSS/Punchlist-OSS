import path from 'node:path';
import { comparisonKey } from '../domain/names';
import { distinctWordOverlap, fold, tokens } from '../domain/words';
import { withoutDates } from './documentDates';
import type { Evidence } from './familyEvidence';
import type { MeaningCandidatePair } from './meaningSearch';

// Fixture values. Task 8 measures these cuts against room evidence.
const PROVISIONAL_WORD_SHARE = 0.2;
const PROVISIONAL_PAGE_SHARE = 0.5;
const PROVISIONAL_COMPARISON_CONTAINMENT = 0.8;
const PROVISIONAL_VERSION_LINEAGE = /\p{N}+(?:\.\p{N}+)*/gu;

type Pair = MeaningCandidatePair;
type Buckets = Map<string, Set<string>>;
type Posting = { ids: string[] };

const lexical = (left: string, right: string) => left === right ? 0 : left < right ? -1 : 1;
const comparePairs = (left: Pair, right: Pair) => lexical(left[0], right[0]) || lexical(left[1], right[1]);

export function familyNameStem(name: string): string {
  // Display-only drafts have no replay timestamp to validate compact date candidates (#2098).
  return withoutDates(path.parse(name).name, null);
}

function add(buckets: Buckets, key: string, id: string): void {
  const ids = buckets.get(key) ?? new Set<string>();
  ids.add(id);
  buckets.set(key, ids);
}

function lineageOf(ancestors: Evidence['places'][number]['components']): string | undefined {
  const names = ancestors.map(({ withoutDate }) => comparisonKey(withoutDate.trim()));
  if (names.some(Boolean)) return JSON.stringify(names);
}

function versionLineage(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const marks = [...text.matchAll(PROVISIONAL_VERSION_LINEAGE)];
  if (marks.length === 1 && /\p{L}/u.test(text)) {
    return comparisonKey(text.replace(PROVISIONAL_VERSION_LINEAGE, '#'));
  }
}

type Branch = { ids: Set<string>; names: Buckets };

// #2098 A shared stem can cover several renditions even when a copy has another name.
function assorted(branch: Branch): boolean {
  return branch.ids.size > 1 && ![...branch.names.values()].some((ids) => ids.size === branch.ids.size);
}

function nonWordPostings(docs: readonly Evidence[]): Posting[] {
  const buckets: Buckets = new Map();
  const branches = new Map<string, Branch>();
  const datedLineages: Buckets = new Map();
  for (const doc of docs) {
    for (const { components, stem } of doc.places) {
      const ancestors = components.slice(0, -1);
      const branch = JSON.stringify(ancestors.map((component) => comparisonKey(component.name)));
      const lineage = lineageOf(ancestors);
      add(buckets, 'place:' + JSON.stringify(components.map((component) => comparisonKey(component.name))), doc.docId);
      const members = branches.get(branch) ?? { ids: new Set<string>(), names: new Map() };
      members.ids.add(doc.docId);
      branches.set(branch, members);
      if (stem) {
        const key = 'name:' + comparisonKey(stem);
        add(members.names, key, doc.docId);
        add(buckets, key, doc.docId);
      }
      if (lineage && ancestors.some((component) => component.date)) add(datedLineages, lineage, branch);
    }
    const title = doc.metadata.title?.trim();
    const version = versionLineage(doc.versionWithoutDates);
    if (title) add(buckets, 'title:' + comparisonKey(title), doc.docId);
    if (version) add(buckets, 'version:' + version, doc.docId);
  }
  for (const [lineage, paths] of datedLineages) {
    const siblings = [...paths].map((path) => branches.get(path)!);
    if (siblings.length < 2 || siblings.some(assorted)) continue;
    buckets.set('lineage:' + lineage, new Set(siblings.flatMap(({ ids }) => [...ids])));
  }
  return [...buckets.values()].filter((ids) => ids.size > 1).map((ids) => ({ ids: [...ids] }));
}

function wordPostings(docs: readonly Evidence[]): Posting[] {
  const buckets: Buckets = new Map();
  for (const { docId, words, summary, keywords } of docs) {
    const description = [summary ?? '', ...keywords ?? []].flatMap(tokens).map(fold);
    for (const word of new Set([...(words ?? []), ...description])) add(buckets, word, docId);
  }
  // #2098 In a small room the frequency test would suppress every pair.
  const share = docs.length * PROVISIONAL_WORD_SHARE;
  const shareAllows = (count: number) => share <= 2 ? count < docs.length || docs.length === 2 : count < share;
  return [...buckets.values()].filter((ids) => ids.size > 1 && shareAllows(ids.size))
    .map((ids) => ({ ids: [...ids] }));
}

/** Path compression keeps successive joins cheap even for long chains. */
export function connectedRoots(edges: Iterable<Pair>): (id: string) => string {
  const parents = new Map<string, string>();
  function root(id: string): string {
    let head = id;
    while (parents.has(head)) head = parents.get(head)!;
    while (id !== head) {
      const next = parents.get(id)!;
      parents.set(id, head);
      id = next;
    }
    return head;
  }
  for (const [from, to] of edges) {
    const left = root(from);
    const right = root(to);
    if (left !== right) parents.set(right, left);
  }
  return root;
}

function completePairs(ids: readonly string[]): Pair[] {
  const pairs: Pair[] = [];
  for (let left = 0; left < ids.length; left++) {
    for (let right = left + 1; right < ids.length; right++) pairs.push([ids[left], ids[right]]);
  }
  return pairs;
}

function expand(postings: readonly Posting[]): Pair[] {
  const neighbors: Buckets = new Map();
  for (const { ids } of postings) {
    ids.sort();
    for (let left = 0; left < ids.length; left++) {
      const targets = neighbors.get(ids[left]) ?? new Set<string>();
      neighbors.set(ids[left], targets);
      for (let right = left + 1; right < ids.length; right++) targets.add(ids[right]);
    }
  }
  return [...neighbors.keys()].sort().flatMap((left) =>
    [...neighbors.get(left)!].sort().map((right): Pair => [left, right]));
}

function comparisonPairs(pairs: readonly Pair[], docs: readonly Evidence[]): Pair[] {
  const byId = new Map(docs.map((doc) => [doc.docId, doc]));
  const terms = new Map(docs.map(({ docId, words }) => [docId, new Set(words)]));
  function canCompare(candidate: Evidence, draft: Evidence): boolean {
    const candidateWords = terms.get(candidate.docId)!;
    const draftWords = terms.get(draft.docId)!;
    const pageShare = candidate.pages && draft.pages ? candidate.pages / draft.pages : undefined;
    if (pageShare && pageShare > 1 / PROVISIONAL_PAGE_SHARE) return false;
    const { title, author } = candidate.metadata;
    const matchingProperties = title && author && title === draft.metadata.title && author === draft.metadata.author;
    const partial = !!pageShare && pageShare < PROVISIONAL_PAGE_SHARE;
    if (!partial && !candidate.tracked && !matchingProperties) return false;
    const overlap = distinctWordOverlap(candidateWords, draftWords);
    return overlap > 0 && (partial && overlap >= candidateWords.size * PROVISIONAL_COMPARISON_CONTAINMENT
      || !!(candidate.tracked || matchingProperties)
        && overlap >= draftWords.size * PROVISIONAL_COMPARISON_CONTAINMENT);
  }
  return pairs.flatMap(([left, right]) => {
    const sides: Pair[] = [];
    if (canCompare(byId.get(left)!, byId.get(right)!)) sides.push([left, right]);
    if (canCompare(byId.get(right)!, byId.get(left)!)) sides.push([right, left]);
    return sides;
  }).sort(comparePairs);
}

/** Propose from the shared evidence snapshot. The pair list is the input to batched meaning scoring. */
export function proposeGroups(evidence: readonly Evidence[]) {
  const hashes = new Set<string>();
  const docs = [...evidence].sort((left, right) => lexical(left.docId, right.docId)).filter(({ hash }) => {
    if (hashes.has(hash)) return false;
    hashes.add(hash);
    return true;
  });
  const words = wordPostings(docs);
  const postings = [...nonWordPostings(docs), ...words];
  // #2098 One posting covering the room already proves every nominated edge.
  const complete = postings.some(({ ids }) => ids.length === docs.length) ? docs.map(({ docId }) => docId) : null;
  let pairs: Pair[] | undefined;
  const nominated = () => pairs ??= complete ? completePairs(complete) : expand(postings);
  return {
    get pairs() { return nominated(); },
    get groups() { return revisionGroups(nominated()); },
    get comparisonPairs() { return comparisonPairs(nominated(), docs); },
  };
}

// #2098 A complete ordered edge list proves one clique without building another copy of its graph.
function completeClique(pairs: readonly Pair[], versionOf?: ReadonlyMap<string, string>) {
  const first = pairs[0]?.[0];
  if (first === undefined) return;
  const ids = [first];
  for (const [left, right] of pairs) {
    if (left !== first) break;
    if (right <= ids.at(-1)!) return;
    ids.push(right);
  }
  if (ids.length * (ids.length - 1) / 2 !== pairs.length
    || versionOf && ids.some((id) => versionOf.get(id) !== id)) return;
  let index = 0;
  for (let left = 0; left < ids.length; left++) {
    for (let right = left + 1; right < ids.length; right++) {
      const pair = pairs[index++];
      if (pair[0] !== ids[left] || pair[1] !== ids[right]) return;
    }
  }
  return ids;
}

/** Project only checked revision edges onto versions. Each edge keeps its nominated rendition witness in pairs. */
export function revisionGroups(pairs: readonly Pair[], versions?: readonly (readonly string[])[]): string[][] {
  const versionOf = versions && new Map(versions.flatMap((ids) => ids.map((id) => [id, ids[0]] as const)));
  const complete = completeClique(pairs, versionOf);
  if (complete) return [complete];
  const adjacency: Buckets = new Map();
  const edges: Pair[] = [];
  for (const [from, to] of pairs) {
    const left = versionOf ? versionOf.get(from) : from;
    const right = versionOf ? versionOf.get(to) : to;
    if (left === undefined || right === undefined || left === right) continue;
    edges.push([left, right]);
    add(adjacency, left, right);
    add(adjacency, right, left);
  }
  const root = connectedRoots(edges);
  const components: Buckets = new Map();
  for (const id of adjacency.keys()) add(components, root(id), id);
  const groups = [...components.values()].flatMap((ids) => maximalCliques([...ids].sort(), adjacency));
  return groups.sort((left, right) => lexical(JSON.stringify(left), JSON.stringify(right)));
}

function maximalCliques(ids: string[], adjacency: Buckets): string[][] {
  const groups: string[][] = [];
  // #2098 Avoid recursive search for a complete nomination, including deal-scale same-name revisions.
  if (ids.every((id) => adjacency.get(id)!.size === ids.length - 1)) return [ids];
  // Bron–Kerbosch with a pivot enumerates only groups with evidence for every pair.
  function visit(members: string[], remaining: Set<string>, excluded: Set<string>) {
    if (!remaining.size && !excluded.size) {
      groups.push([...members].sort());
      return;
    }
    const pivot = remaining.values().next().value ?? excluded.values().next().value!;
    const neighbours = adjacency.get(pivot)!;
    for (const candidate of remaining) {
      if (neighbours.has(candidate)) continue;
      const adjacent = adjacency.get(candidate)!;
      const next = new Set([...remaining].filter((id) => adjacent.has(id)));
      const seen = new Set([...excluded].filter((id) => adjacent.has(id)));
      visit([...members, candidate], next, seen);
      remaining.delete(candidate);
      excluded.add(candidate);
    }
  }
  visit([], new Set(ids), new Set());
  return groups;
}
