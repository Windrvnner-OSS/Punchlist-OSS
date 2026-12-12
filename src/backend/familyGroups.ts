import path from 'node:path';
import { comparisonKey } from '../domain/names';
import { distinctWordOverlap, fold, tokens } from '../domain/words';
import { withoutDates } from './documentDates';
import type { Evidence } from './familyEvidence';
import { candidatePairKey, type MeaningCandidatePair } from './meaningSearch';

// Fixture values. Task 8 measures these cuts and the work discarded at each limit.
const PROVISIONAL_WORD_SHARE = 0.2;
const PROVISIONAL_WORD_DEGREE = 2;
const PROVISIONAL_WORD_OVERLAP = 1;
const PROVISIONAL_EXPANSION_WORK = 12000;
const PROVISIONAL_CLIQUE_WORK = 12000;
const PROVISIONAL_PAGE_SHARE = 0.5;
const PROVISIONAL_COMPARISON_CONTAINMENT = 0.8;
const PROVISIONAL_VERSION_LINEAGE = /\p{N}+(?:\.\p{N}+)*/gu;

type Pair = MeaningCandidatePair;
type Buckets = Map<string, Set<string>>;
type Posting = { ids: string[]; term?: string };
type WorkLimit = (ids: string[], term?: string) => void;
type Edge = { pair: Pair; structural: boolean; overlap: number };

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
  return [...buckets].filter(([, ids]) => ids.size > 1 && ids.size < docs.length * PROVISIONAL_WORD_SHARE)
    .map(([term, ids]) => ({ ids: [...ids], term }))
    .sort((left, right) => left.ids.length - right.ids.length || lexical(left.term, right.term));
}

/** Join buckets by their first member before expanding any posting pairs. */
function postingComponents(postings: readonly Posting[]): Posting[][] {
  const roots = connectedRoots(postings.flatMap(({ ids }) => ids.slice(1).map((id): Pair => [ids[0], id])));
  const groups = new Map<string, Posting[]>();
  for (const posting of postings) {
    const id = roots(posting.ids[0]);
    const group = groups.get(id) ?? [];
    group.push(posting);
    groups.set(id, group);
  }
  return [...groups.values()];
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

function expansionWork({ ids }: Posting): number {
  return ids.length * (ids.length - 1) / 2;
}

function expand(postings: readonly Posting[]): Edge[] {
  const edges = new Map<string, Edge>();
  for (const { ids, term } of postings) {
    for (let left = 0; left < ids.length; left++) {
      for (let right = left + 1; right < ids.length; right++) {
        const pair: Pair = [ids[left], ids[right]];
        const key = candidatePairKey(pair);
        const edge = edges.get(key) ?? { pair, structural: false, overlap: 0 };
        if (term !== undefined) edge.overlap++;
        else edge.structural = true;
        edges.set(key, edge);
      }
    }
  }
  return [...edges.values()];
}

function admitEdges(edges: readonly Edge[]): Pair[] {
  const pairs = edges.filter(({ structural }) => structural).map(({ pair }) => pair);
  const wordOnly = edges.filter(({ structural, overlap }) => !structural && overlap >= PROVISIONAL_WORD_OVERLAP)
    .sort((left, right) => right.overlap - left.overlap || comparePairs(left.pair, right.pair));
  const degree = new Map<string, number>();
  for (const { pair } of wordOnly) {
    const [left, right] = pair;
    const leftDegree = degree.get(left) ?? 0;
    const rightDegree = degree.get(right) ?? 0;
    if (leftDegree >= PROVISIONAL_WORD_DEGREE || rightDegree >= PROVISIONAL_WORD_DEGREE) continue;
    degree.set(left, leftDegree + 1);
    degree.set(right, rightDegree + 1);
    pairs.push(pair);
  }
  return pairs;
}

function comparisonPairs(pairs: readonly Pair[], docs: readonly Evidence[]): Pair[] {
  const byId = new Map(docs.map((doc) => [doc.docId, doc]));
  const terms = new Map(docs.map(({ docId, words }) => [docId, new Set(words)]));
  function canCompare(candidate: Evidence, draft: Evidence): boolean {
    const candidateWords = terms.get(candidate.docId)!;
    const draftWords = terms.get(draft.docId)!;
    const overlap = distinctWordOverlap(candidateWords, draftWords);
    const pageShare = candidate.pages && draft.pages ? candidate.pages / draft.pages : undefined;
    if (pageShare && pageShare < PROVISIONAL_PAGE_SHARE
      && overlap >= candidateWords.size * PROVISIONAL_COMPARISON_CONTAINMENT && overlap > 0) return true;
    if (pageShare && pageShare > 1 / PROVISIONAL_PAGE_SHARE) return false;
    const { title, author } = candidate.metadata;
    const matchingProperties = title && author && title === draft.metadata.title && author === draft.metadata.author;
    return !!(candidate.tracked || matchingProperties)
      && overlap > 0 && overlap >= draftWords.size * PROVISIONAL_COMPARISON_CONTAINMENT;
  }
  return pairs.flatMap(([left, right]) => {
    const sides: Pair[] = [];
    if (canCompare(byId.get(left)!, byId.get(right)!)) sides.push([left, right]);
    if (canCompare(byId.get(right)!, byId.get(left)!)) sides.push([right, left]);
    return sides;
  }).sort(comparePairs);
}

// #2098 Word postings must never join or exhaust structural components before nomination.
function structuralCandidates(docs: readonly Evidence[], onWorkLimit?: WorkLimit): Posting[] {
  const postings: Posting[] = [];
  for (const component of postingComponents(nonWordPostings(docs))) {
    const work = component.reduce((sum, posting) => sum + expansionWork(posting), 0);
    if (work > PROVISIONAL_EXPANSION_WORK) {
      onWorkLimit?.([...new Set(component.flatMap(({ ids }) => ids))].sort());
      continue;
    }
    postings.push(...component);
  }
  return postings;
}

/** Propose from the shared evidence snapshot. The pair list is the input to batched meaning scoring. */
export function proposeGroups(evidence: readonly Evidence[], onWorkLimit?: WorkLimit) {
  const hashes = new Set<string>();
  const docs = [...evidence].sort((left, right) => lexical(left.docId, right.docId)).filter(({ hash }) => {
    if (hashes.has(hash)) return false;
    hashes.add(hash);
    return true;
  });
  const postings = structuralCandidates(docs, onWorkLimit);
  let wordPostingWork = 0;
  // #2098 Charge rarer terms first within each word component, independently of structural work.
  for (const component of postingComponents(wordPostings(docs))) {
    let remaining = PROVISIONAL_EXPANSION_WORK;
    for (const posting of component) {
      const work = expansionWork(posting);
      if (work > remaining) {
        onWorkLimit?.(posting.ids, posting.term);
        continue;
      }
      remaining -= work;
      wordPostingWork += work;
      postings.push(posting);
    }
  }
  const pairs = admitEdges(expand(postings));
  pairs.sort(comparePairs);
  return { pairs, groups: revisionGroups(pairs), comparisonPairs: comparisonPairs(pairs, docs), wordPostingWork };
}

/** Project only checked revision edges onto versions. Each edge keeps its nominated rendition witness in pairs. */
export function revisionGroups(pairs: readonly Pair[], versions?: readonly (readonly string[])[]): string[][] {
  const versionOf = versions && new Map(versions.flatMap((ids) => ids.map((id) => [id, ids[0]] as const)));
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
  let work = PROVISIONAL_CLIQUE_WORK;
  // Bron–Kerbosch with a pivot. Charge every visit and each scan, including branches producing no clique.
  function visit(members: string[], remaining: Set<string>, excluded: Set<string>): boolean {
    work -= 1 + remaining.size + excluded.size;
    if (work < 0) return false;
    if (!remaining.size && !excluded.size) {
      groups.push([...members].sort());
      return true;
    }
    const pivot = remaining.values().next().value ?? excluded.values().next().value!;
    const neighbours = adjacency.get(pivot)!;
    for (const candidate of remaining) {
      if (neighbours.has(candidate)) continue;
      work -= remaining.size + excluded.size;
      if (work < 0) return false;
      const adjacent = adjacency.get(candidate)!;
      const next = new Set([...remaining].filter((id) => adjacent.has(id)));
      const seen = new Set([...excluded].filter((id) => adjacent.has(id)));
      if (!visit([...members, candidate], next, seen)) return false;
      remaining.delete(candidate);
      excluded.add(candidate);
    }
    return true;
  }
  return visit([], new Set(ids), new Set()) ? groups : [];
}
