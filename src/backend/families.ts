import path from 'node:path';
import { comparisonKey } from '../domain/names';
import { familyNameStem } from './familyGroups';
import type { DocRecord } from './documents';
import { applyFamilyLinks, type LinkRead } from './familyLinks';
import { newestAmong, type VersionOrder } from './familyOrder';
import { roomPath } from './roomPath';

// Project checked versions and their renditions, with verified latest and last complete pointers when established.
// Unresolved documents stay separate. Explicit links, unlinks and current choices take precedence.
export interface Draft {
  docId: string;
  path: string;
  name?: string;
  gone?: boolean;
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
  order?: VersionOrder;
  latestVersionId?: string;
  lastCompleteVersionId?: string;
  attachments?: readonly string[];
}

export interface Family {
  versions?: readonly FamilyVersion[];
  order?: VersionOrder;
  latestVersionId?: string;
  missingLatestVersionId?: string;
  lastCompleteVersionId?: string;
  name: string;
  drafts: FamilyDraft[];
  linked: boolean;
  chosen: boolean;
  /** The explicit link key, not the display label. */
  key?: string;
  /** The explicitly selected id, even when that draft is gone. */
  selectedDocId: string | null;
}

type DraftRecord = Pick<DocRecord, 'docId' | 'name' | 'folder' | 'rel' | 'stated' | 'times'>;

export function draftOf(record: DraftRecord, path = roomPath(record), gone = false): Draft {
  const { docId, name, stated, times } = record;
  return { docId, path, name, gone, stated, times };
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

function automaticFamilyName(drafts: readonly FamilyDraft[]): string {
  const names = drafts.map(({ name }) => familyNameStem(name));
  const shared = names[0];
  const key = comparisonKey(shared ?? '');
  if (!key || names.some((name) => comparisonKey(name) !== key)) return familyName(drafts);
  const extension = path.extname(drafts[0].name);
  const sameExtension = drafts.every(({ name }) => comparisonKey(path.extname(name)) === comparisonKey(extension));
  return sameExtension ? shared + extension : shared;
}

/** Apply validated decisions to the roster remaining after explicit links and unlinks. */
export function automaticFamilies(docs: readonly Draft[], decisions?: readonly FamilyDecision[]): Family[] {
  if (!decisions) return [];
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
  const latestVersionId = currentVersion(latest, versions, byId, unchanged, decision.order);
  const lastComplete = versions.find(({ id, completeness, renditions }) => id === decision.lastCompleteVersionId
    && completeness === 'complete' && renditions.some((docId) => !byId.get(docId)?.gone));
  const lastCompleteVersionId = lastComplete?.id;
  const current = versions.find(({ id }) => id === latestVersionId)?.renditions;
  return [{
    name: automaticFamilyName(drafts), drafts: drafts.map((draft) => ({
      ...draft, current: !draft.gone && (current?.includes(draft.docId) ?? false),
    })),
    versions, latestVersionId, lastCompleteVersionId, linked: false, chosen: false, selectedDocId: null,
    // #1801: kept even when no replacement can be named, so the notice can say no draft is current
    missingLatestVersionId: latest && latestVersionId !== latest.id ? latest.id : undefined,
  }];
}

// #1801: The saved order still ranks the versions that remain after the roster changed.
function currentVersion(
  latest: FamilyVersion | undefined, versions: readonly FamilyVersion[],
  byId: ReadonlyMap<string, FamilyDraft>, unchanged: boolean, order?: VersionOrder,
): string | undefined {
  const live = (version: FamilyVersion) => version.renditions.some((id) => !byId.get(id)?.gone);
  if (latest && (unchanged || latest.backing) && live(latest)) return latest.id;
  const liveIds = versions.filter(live).map(({ id }) => id);
  return newestAmong(liveIds, order);
}

export function families(
  docs: readonly Draft[], links: readonly LinkRead[] = [], decisions?: readonly FamilyDecision[],
): Family[] {
  return applyFamilyLinks(docs, links, decisions).families;
}
