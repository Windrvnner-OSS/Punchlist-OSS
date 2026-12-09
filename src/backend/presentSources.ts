import { asData } from './documentData';
import { familyBlock, visibleFamily } from './familyClues';
import type { DocRecord } from './documents';
import type { Family } from './families';
import type { PresenceCheck } from './presence';

export const SOURCE_GONE = 'source-gone';

export type ConfirmPresent = (dealId: string, docIds: readonly string[]) => Promise<PresenceCheck>;
export type SourceRef = { dealId: string; rec: { docId: string } };
export type MissingSource = (doc: SourceRef, reason: string) => void;

/** Share one confirmation per scope, retaining the input order and any repeated references. */
export async function confirmSourceGroups<T, Group>(
  docs: readonly T[], scope: (doc: T) => Group | undefined, idOf: (doc: T) => string,
  confirm: (group: Group, ids: readonly string[]) => Promise<PresenceCheck>,
  missing: (doc: T, reason: string) => void,
): Promise<T[]> {
  const groups = new Map<Group, Map<string, T>>();
  for (const doc of docs) {
    const key = scope(doc);
    if (key === undefined) continue;
    const group = groups.get(key) ?? new Map<string, T>();
    group.set(idOf(doc), doc);
    groups.set(key, group);
  }
  const present = new Map<Group, Set<string>>();
  for (const [key, group] of groups) {
    const checked = await confirm(key, [...group.keys()]);
    present.set(key, new Set(checked.present));
    for (const { docId, reason } of checked.missing) {
      const doc = group.get(docId);
      if (doc !== undefined) missing(doc, reason);
    }
  }
  return docs.filter((doc) => {
    const key = scope(doc);
    return key === undefined || present.get(key)?.has(idOf(doc));
  });
}

export async function presentSources<T extends SourceRef>(
  confirm: ConfirmPresent | undefined, docs: readonly T[], missing: MissingSource,
): Promise<T[]> {
  return confirm ? confirmSourceGroups(docs, (doc) => doc.dealId, (doc) => doc.rec.docId, confirm, missing) : [...docs];
}

export interface PreparedSource extends SourceRef {
  file?: string;
  listing?: string;
}

export type ListingPart = {
  text: string;
  project: (missing: ReadonlySet<string>) => string;
};
export type Preparation = {
  sources: PreparedSource[];
  listing: string;
  parts: ListingPart[];
  missing: Map<string, string>;
};
export const sourceKey = (dealId: string, docId: string) => `${dealId}/${docId}`;
/** Preserve deal identity independently of the provider file array. */
export function prepareSources(
  sources: PreparedSource[], listing = '', parts: ListingPart[] = [],
): Preparation {
  return { sources, listing, parts, missing: new Map() };
}

export function extendPreparation(
  preparation: Preparation, sources: PreparedSource[], parts: ListingPart[],
): void {
  preparation.sources = [...preparation.sources, ...sources];
  preparation.parts = [...preparation.parts, ...parts];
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
  preparation?: Preparation;
  conversation?: string;
  results?: { id: string; text: string }[];
  kind?: string;
}

export async function confirmPrepared<T extends PreparedInput>(
  input: T, confirm: ConfirmPresent | undefined, missing: MissingSource, alreadyMissing?: ReadonlySet<string>,
): Promise<T> {
  const prepared = input.preparation;
  if (!prepared || !confirm) return input;
  const gone = new Set<string>();
  prepared.missing.clear();
  const surviving = await presentSources(confirm, prepared.sources, (doc, reason) => {
    gone.add(sourceKey(doc.dealId, doc.rec.docId));
    prepared.missing.set(sourceKey(doc.dealId, doc.rec.docId), reason);
    missing(doc, reason);
  });
  if (!gone.size) return input;
  const allGone = !surviving.length
    || (prepared.sources.some(({ file }) => file !== undefined) && surviving.every(({ file }) => file === undefined));
  if (allGone || (input.conversation && [...gone].some((key) => !alreadyMissing?.has(key)))) {
    const reason = [...new Set(prepared.missing.values())].join(' ');
    throw Object.assign(new Error(`Could not be checked: ${reason}`), {
      code: SOURCE_GONE, retryable: false, allGone,
    });
  }
  const left = new Set(surviving.map(({ file }) => file));
  const goneFiles = new Set(prepared.sources
    .filter(({ dealId, rec }) => gone.has(sourceKey(dealId, rec.docId))).map(({ file }) => file));
  const files = input.files?.filter((file) => left.has(file) || !goneFiles.has(file));
  let listing = prepared.listing;
  for (const source of prepared.sources) {
    if (source.listing && gone.has(sourceKey(source.dealId, source.rec.docId))) {
      listing = listing.replace(source.listing, () => '');
    }
  }
  const project = (text: string) => {
    let shown = prepared.listing ? text.replace(prepared.listing, () => listing) : text;
    for (const part of prepared.parts) {
      if (shown.includes(part.text)) shown = shown.replaceAll(part.text, () => part.project(gone));
    }
    return shown;
  };
  const results = input.results?.map((result) => ({ ...result, text: project(result.text) }));
  return { ...input, files, prompt: project(input.prompt), ...(results ? { results } : {}) };
}

export function modelRequestPresence(
  confirm: ConfirmPresent | undefined, keep: (what: string, id: string, error: unknown) => void,
) {
  const missingSource: MissingSource = (doc, reason) => keep('document presence', doc.rec.docId, reason);
  async function requestWithPresentSources<T extends PreparedInput>(input: T, alreadyMissing?: ReadonlySet<string>) {
    const { kind: _kind, preparation: _preparation, ...request } =
      await confirmPrepared(input, confirm, missingSource, alreadyMissing);
    return request;
  }
  return { requestWithPresentSources, missingSource };
}

/** Name the documents that could not be opened when the read cannot proceed (#417). */
export function unopenedSources(docs: readonly { rec: Pick<DocRecord, 'name'> }[], reasons?: Iterable<string>) {
  return {
    kind: 'failed' as const, message: 'The documents for this could not be opened on this PC',
    cause: reasons ? [...reasons].join(' ') : docs.map(({ rec }) => rec.name).join(', '),
  };
}
