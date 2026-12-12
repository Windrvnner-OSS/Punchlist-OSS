import path from 'node:path';
import { comparisonKey } from '../domain/names';
import { connectedRoots, familyNameStem } from './familyGroups';
import type { DocRecord } from './documents';
import { applyFamilyLinks, type LinkRead } from './familyLinks';
import { roomPath } from './roomPath';

// Project checked versions and their renditions, with verified latest and last complete pointers when established.
// Unresolved documents stay separate. Explicit links, unlinks and current choices take precedence.
export interface Draft {
  docId: string;
  path: string;
  name?: string;
  gone?: boolean;
  relations?: DocRecord['relations'];
  stated?: DocRecord['stated'];
  times?: DocRecord['times'];
}

export interface FamilyDraft {
  docId: string;
  path: string;
  name: string;
  folder: string;
  date: string | null;
  gone: boolean;
  current: boolean;
}

interface FamilyEdge {
  from: string;
  to: string;
  reason: string;
}

export interface ComparisonBacking {
  scope: 'full' | 'partial';
  original: string | null;
  originalPages?: readonly number[];
}

export interface FamilyVersion {
  id: string;
  renditions: readonly string[];
  completeness: 'complete' | 'partial';
  backing?: ComparisonBacking;
  attachments?: readonly string[];
}

export interface FamilyDecision {
  versions: readonly FamilyVersion[];
  latestVersionId?: string;
  lastCompleteVersionId?: string;
  attachments?: readonly string[];
}

export interface Family {
  versions?: readonly FamilyVersion[];
  latestVersionId?: string;
  lastCompleteVersionId?: string;
  name: string;
  drafts: FamilyDraft[];
  linked: boolean;
  chosen: boolean;
  /** The explicit link key, not the display label. */
  key?: string;
  edges?: FamilyEdge[];
  /** The explicitly selected id, even when that draft is gone. */
  selectedDocId: string | null;
}

type DraftRecord = Pick<DocRecord, 'docId' | 'name' | 'folder' | 'rel' | 'relations' | 'stated' | 'times'>;

export function draftOf(record: DraftRecord, path = roomPath(record), gone = false): Draft {
  const { docId, name, relations, stated, times } = record;
  return { docId, path, name, gone, relations, stated, times };
}

export function familyDraft(doc: Draft): FamilyDraft {
  const parts = doc.path.split(/[\\/]/);
  const name = doc.name ?? parts.at(-1) ?? '';
  return {
    docId: doc.docId, path: doc.path, name, folder: parts.slice(0, -1).join('/'),
    date: doc.stated?.date?.quote ?? null, gone: doc.gone ?? false, current: false,
  };
}

export function familyName(drafts: readonly FamilyDraft[]): string {
  return drafts.find(({ current }) => current)?.name ?? drafts.map(({ name }) => name).join(' / ');
}

function acceptedEdges(docs: readonly Draft[]): FamilyEdge[] {
  const ids = new Set(docs.map(({ docId }) => docId));
  const edges: FamilyEdge[] = [];
  for (const { docId, relations } of docs) {
    if (!relations) continue;
    for (const to of relations.same) {
      if (to !== docId && ids.has(to)) edges.push({ from: docId, to, reason: relations.reason });
    }
  }
  return edges;
}

function automaticFamilyName(drafts: readonly FamilyDraft[]): string {
  const names = drafts.map(({ name }) => familyNameStem(name));
  const shared = names[0];
  const key = comparisonKey(shared ?? '');
  if (!key || names.some((name) => comparisonKey(name) !== key)) return familyName(drafts);
  const extension = path.extname(drafts[0].name);
  const sameExtension = drafts.every(({ name }) => comparisonKey(path.extname(name)) === comparisonKey(extension));
  return sameExtension ? shared + extension : shared;
}

/** Comparisons are not clean drafts, regardless of which direction proposed a same-draft edge. */
function relationFamilies(docs: readonly Draft[]): Family[] {
  const clean = docs.filter(({ relations }) => !relations?.comparison);
  const edges = acceptedEdges(clean);
  const root = connectedRoots(edges.map(({ from, to }) => [from, to]));
  const groups = new Map<string, { drafts: FamilyDraft[]; edges: FamilyEdge[] }>();
  for (const edge of edges) {
    const key = root(edge.from);
    const group = groups.get(key) ?? { drafts: [], edges: [] };
    group.edges.push(edge);
    groups.set(key, group);
  }
  for (const doc of clean) groups.get(root(doc.docId))?.drafts.push(familyDraft(doc));
  return [...groups.values()].filter(({ drafts }) => drafts.some(({ gone }) => !gone))
    .map(({ drafts, edges }) => ({
      name: automaticFamilyName(drafts), drafts, edges, linked: false, chosen: false, selectedDocId: null,
    }));
}

/** Apply validated decisions to the roster remaining after explicit links and unlinks. */
export function automaticFamilies(docs: readonly Draft[], decisions?: readonly FamilyDecision[]): Family[] {
  if (!decisions) return relationFamilies(docs);
  const byId = new Map(docs.map((doc) => [doc.docId, familyDraft(doc)]));
  return decisions.flatMap((decision) => decidedFamily(decision, byId));
}

function decidedFamily(decision: FamilyDecision, byId: ReadonlyMap<string, FamilyDraft>): Family[] {
  const versions = decision.versions.flatMap((version) => {
    const renditions = version.renditions.filter((id) => byId.has(id));
    if (!renditions.length) return [];
    const attachments = (version.attachments ?? (version.id === decision.latestVersionId ? decision.attachments : []))
      ?.filter((id) => byId.has(id));
    return [{ ...version, renditions, attachments }];
  });
  const drafts = versions.flatMap(({ renditions }) => renditions.map((id) => byId.get(id)!));
  const latest = versions.find(({ id }) => id === decision.latestVersionId);
  if ((drafts.length < 2 && !latest?.backing) || drafts.every(({ gone }) => gone)) return [];
  const storedSizes = new Map(decision.versions.map(({ id, renditions }) => [id, renditions.length]));
  const unchanged = versions.length === decision.versions.length
    && versions.every(({ id, renditions }) => storedSizes.get(id) === renditions.length);
  const latestVersionId = (unchanged || latest?.backing) && latest?.renditions.some((id) => !byId.get(id)?.gone)
    ? latest.id : undefined;
  const lastComplete = versions.find(({ id, completeness, renditions }) => id === decision.lastCompleteVersionId
    && completeness === 'complete' && renditions.some((docId) => !byId.get(docId)?.gone));
  const lastCompleteVersionId = lastComplete?.id;
  const current = versions.find(({ id }) => id === latestVersionId)?.renditions;
  return [{
    name: automaticFamilyName(drafts), drafts: drafts.map((draft) => ({
      ...draft, current: !draft.gone && (current?.includes(draft.docId) ?? false),
    })),
    versions, latestVersionId, lastCompleteVersionId, linked: false, chosen: false, selectedDocId: null,
  }];
}

export function families(
  docs: readonly Draft[], links: readonly LinkRead[] = [], decisions?: readonly FamilyDecision[],
): Family[] {
  return applyFamilyLinks(docs, links, decisions).families;
}
