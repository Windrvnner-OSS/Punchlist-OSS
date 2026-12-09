import { asData } from './documentData';
import { familyBlock, visibleFamily } from './familyClues';
import type { DocRecord } from './documents';
import type { Family } from './families';
import type { PresenceCheck } from './presence';

export const SOURCE_GONE = 'source-gone';

export type ConfirmPresent = (dealId: string, docIds: readonly string[]) => Promise<PresenceCheck>;
export type SourceRef = { dealId: string; rec: { docId: string } };
type Missing = (doc: SourceRef, reason: string) => void;

export async function presentSources<T extends SourceRef>(
  confirm: ConfirmPresent | undefined, docs: readonly T[], missing: Missing,
): Promise<T[]> {
  if (!confirm) return [...docs];
  const groups = new Map<string, Map<string, T>>();
  for (const doc of docs) {
    const group = groups.get(doc.dealId) ?? new Map<string, T>();
    group.set(doc.rec.docId, doc);
    groups.set(doc.dealId, group);
  }
  const present = new Set<T>();
  for (const [dealId, group] of groups) {
    const checked = await confirm(dealId, [...group.keys()]);
    for (const id of checked.present) {
      const doc = group.get(id);
      if (doc) present.add(doc);
    }
    for (const { docId, reason } of checked.missing) {
      const doc = group.get(docId);
      if (doc) missing(doc, reason);
    }
  }
  return docs.filter((doc) => present.has(groups.get(doc.dealId)!.get(doc.rec.docId)!));
}

export interface PreparedSource extends SourceRef {
  file?: string;
  listing?: string;
}

export type ListingPart = {
  text: string;
  project: (missing: ReadonlySet<string>) => string;
};
type Prepared = {
  sources: PreparedSource[];
  listing: string;
  parts: ListingPart[];
  missing: Map<string, string>;
};
export const sourceKey = (dealId: string, docId: string) => `${dealId}/${docId}`;
const preparations = new WeakMap<string[], Prepared>();

/** Preserve deal identity even if the same provider file is used by two deals. */
export function rememberPreparation(
  files: string[], sources: PreparedSource[], listing = '', parts: ListingPart[] = [],
): void {
  preparations.set(files, { sources, listing, parts, missing: new Map() });
}

export function carryPreparation(from: string[], to: string[]): string[] {
  const prepared = preparations.get(from);
  if (prepared) preparations.set(to, prepared);
  return to;
}

export function missingFromPreparation(files: string[]): ReadonlyMap<string, string> {
  return preparations.get(files)?.missing ?? new Map();
}

export function extendPreparation(files: string[], sources: PreparedSource[], parts: ListingPart[]): void {
  const previous = preparations.get(files);
  rememberPreparation(
    files, [...(previous?.sources ?? []), ...sources], previous?.listing, [...(previous?.parts ?? []), ...parts],
  );
}

export function familyPresencePart(
  dealId: string, family: Family, records: ReadonlyMap<string, DocRecord>,
  handle: (id: string) => string, room?: string,
) {
  const sources = family.drafts.flatMap(({ docId }) => {
    const rec = records.get(docId);
    return rec ? [{ dealId, rec }] : [];
  });
  const render = (part: Family) => asData(familyBlock(part, records, handle, room));
  const text = render(family);
  const part: ListingPart = {
    text,
    project: (gone) => {
      const present = visibleFamily(family, { has: (id) => gone.has(sourceKey(dealId, id)) });
      if (present === family) return text;
      return present.drafts.length ? render(present) : '';
    },
  };
  return { sources, part };
}

/** A generated line or fenced record can be removed without altering instructions or user text. */
export function documentListingPart(dealId: string, docId: string, text: string): ListingPart {
  const key = sourceKey(dealId, docId);
  return { text, project: (gone) => gone.has(key) ? '' : text };
}

interface PreparedInput {
  prompt: string;
  files?: string[];
  conversation?: string;
  results?: { id: string; text: string }[];
  kind?: string;
}

export async function confirmPrepared<T extends PreparedInput>(
  input: T, confirm: ConfirmPresent | undefined, missing: Missing, alreadyMissing?: ReadonlySet<string>,
): Promise<T> {
  const prepared = input.files && preparations.get(input.files);
  if (!prepared || !confirm) return input;
  const gone = new Set<string>();
  prepared.missing.clear();
  const surviving = await presentSources(confirm, prepared.sources, (doc, reason) => {
    gone.add(sourceKey(doc.dealId, doc.rec.docId));
    prepared.missing.set(sourceKey(doc.dealId, doc.rec.docId), reason);
    missing(doc, reason);
  });
  if (!gone.size) return input;
  if (input.conversation && [...gone].some((key) => !alreadyMissing?.has(key))) {
    throw Object.assign(new Error([...prepared.missing.values()].join(' ')), { code: SOURCE_GONE });
  }
  if (input.kind === 'describe') throw new Error([...prepared.missing.values()].join(' '));
  const left = new Set(surviving.map(({ file }) => file));
  const goneFiles = new Set(prepared.sources
    .filter(({ dealId, rec }) => gone.has(sourceKey(dealId, rec.docId))).map(({ file }) => file));
  const files = input.files?.filter((file) => left.has(file) || !goneFiles.has(file));
  let listing = prepared.listing;
  for (const source of prepared.sources) {
    if (source.listing && gone.has(sourceKey(source.dealId, source.rec.docId))) {
      listing = listing.replace(source.listing, '');
    }
  }
  const project = (text: string) => {
    let shown = prepared.listing ? text.replace(prepared.listing, listing) : text;
    for (const part of prepared.parts) {
      if (shown.includes(part.text)) shown = shown.replaceAll(part.text, part.project(gone));
    }
    return shown;
  };
  const results = input.results?.map((result) => ({ ...result, text: project(result.text) }));
  return { ...input, files, prompt: project(input.prompt), ...(results ? { results } : {}) };
}
