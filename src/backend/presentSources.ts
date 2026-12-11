import { uploadNotice, type ExcludedSources, type SourceLoss } from './checklistLosses';
import { asData } from './documentData';
import { familyBlock, visibleFamily } from './familyClues';
import type { DocRecord } from './documents';
import type { Family } from './families';
import { sourceKey, type PresenceCheck } from './presence';

export { sourceKey } from './presence';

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
  requires?: { docId: string; name: string; dependent: string; attach: boolean };
}

export type ListingPart = {
  text: string;
  project: (missing: ReadonlySet<string>) => string;
};
export const keyOf = ({ dealId, rec }: SourceRef) => sourceKey(dealId, rec.docId);

export type Preparation = {
  sources: PreparedSource[];
  listing: string;
  parts: ListingPart[];
  missing: Map<string, string>;
  /** An omitted upload cannot rejoin this request even if the original becomes readable. */
  unavailableAtPreparation?: ReadonlyMap<string, string>;
  checklistMissing?: ReadonlyMap<string, string>;
  required?: ReadonlySet<string>;
  isolateOnMissing?: ReadonlySet<string>;
  excluded?: ExcludedSources;
};
/** Use the same dispatch result for files, handles, and reply acceptance. */
export function preparedPresent(preparation: Preparation | undefined, dealId: string, docId: string): boolean {
  const key = sourceKey(dealId, docId);
  return !preparation?.missing.has(key) && !preparation?.excluded?.has(key);
}

export function preparedHandles(
  handles: readonly string[], preparation: Preparation | undefined, handleOf: (doc: SourceRef) => string,
): string[] {
  const removed = new Set(preparation?.sources.filter(({ dealId, rec }) =>
    !preparedPresent(preparation, dealId, rec.docId)).map(handleOf));
  return handles.filter((handle) => !removed.has(handle));
}

/** Preserve deal identity independently of the provider file array. */
export function prepareSources(
  sources: PreparedSource[], listing = '', parts: ListingPart[] = [], excluded?: ExcludedSources,
  unavailableAtPreparation?: ReadonlyMap<string, string>,
): Preparation {
  return {
    sources, listing, parts, missing: new Map(unavailableAtPreparation), ...(excluded ? { excluded } : {}),
    ...(unavailableAtPreparation?.size ? { unavailableAtPreparation } : {}),
  };
}

export function extendPreparation(
  preparation: Preparation, sources: PreparedSource[], parts: ListingPart[],
): void {
  preparation.sources = [...preparation.sources, ...sources];
  preparation.parts = [...preparation.parts, ...parts];
  if (preparation.excluded) {
    const keys = sources.map(({ dealId, rec }) => sourceKey(dealId, rec.docId));
    preparation.excluded = preparation.excluded.including(keys);
  }
}

export function familyPresencePart(
  dealId: string, family: Family, records: ReadonlyMap<string, DocRecord>,
  handle: (id: string) => string, room?: string,
) {
  const sources = family.drafts.map(({ docId }) => ({ dealId, rec: records.get(docId) ?? { docId } }));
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
  if (!prepared || (!confirm && !prepared.excluded)) return input;
  const { gone: lost, liveLost, surviving } = await confirmPreparation(prepared, confirm, missing);
  const excluded = [...(prepared.excluded?.keys() ?? [])];
  const gone = new Set([...lost, ...excluded]);
  if (!gone.size) return input;
  const isolate = liveLost.some((key) => prepared.isolateOnMissing?.has(key) && !alreadyMissing?.has(key));
  refuseIncompleteDispatch(input, prepared, lost, surviving, excluded, alreadyMissing, isolate);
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

function refuseIncompleteDispatch(
  input: PreparedInput, prepared: Preparation, lost: ReadonlySet<string>, surviving: PreparedSource[],
  excluded: string[], alreadyMissing: ReadonlySet<string> | undefined, isolate: boolean,
): void {
  const allGone = !surviving.length
    || (prepared.sources.some(({ file }) => file !== undefined) && surviving.every(({ file }) => file === undefined));
  const losses = allGone ? excluded.flatMap((key) => prepared.excluded?.get(key) ?? []) : [];
  if (!lost.size && allGone && input.files?.length) refuseExcludedSources(losses);
  const requiredGone = [...lost].some((key) => prepared.required?.has(key));
  const seenGone = input.conversation && [...lost].some((key) => !alreadyMissing?.has(key));
  if (lost.size && (allGone || requiredGone || seenGone || isolate)) {
    const missing = [...new Set(prepared.missing.values())];
    throw Object.assign(unavailableEvidenceError(losses, missing), {
      code: SOURCE_GONE, retryable: false, allGone,
    });
  }
}

// #417: An attachment-only dispatch cannot proceed after every upload was excluded.
function refuseExcludedSources(losses: SourceLoss[]): void {
  if (losses.length === 1) throw losses[0].reason;
  if (losses.length) throw unavailableEvidenceError(losses);
}

function unavailableEvidenceError(losses: SourceLoss[], missing: string[] = []): Error {
  const reason = [...missing, ...losses.map(uploadNotice)].join(' ');
  const message = `Could not be checked: ${reason}`;
  return losses.length ? new AggregateError(losses.map(({ reason }) => reason), message) : new Error(message);
}

/** #1430: a paired comparison needs its clean draft, attached when this request was to send it. */
async function confirmPreparation(
  prepared: Preparation, confirm: ConfirmPresent | undefined, missing: MissingSource,
) {
  prepared.missing.clear();
  for (const [key, reason] of prepared.unavailableAtPreparation ?? []) prepared.missing.set(key, reason);
  const reject: MissingSource = (doc, reason) => {
    prepared.missing.set(sourceKey(doc.dealId, doc.rec.docId), reason);
    missing(doc, reason);
  };
  const eligible = (doc: SourceRef) => !prepared.excluded?.has(keyOf(doc));
  const checked = await presentSources(confirm, prepared.sources.filter((doc) =>
    eligible(doc) && !prepared.missing.has(keyOf(doc)) && !prepared.checklistMissing?.has(keyOf(doc))), reject);
  const liveLost = [...prepared.missing.keys()].filter((key) => !prepared.unavailableAtPreparation?.has(key));
  for (const [key, reason] of prepared.checklistMissing ?? []) prepared.missing.set(key, reason);
  const surviving = sourcesWithCleanDrafts(checked.filter(eligible), reject);
  return { gone: new Set(prepared.missing.keys()), surviving, liveLost };
}

/** Apply the same comparison prerequisite at preparation and live confirmation. */
export function sourcesWithCleanDrafts<T extends PreparedSource>(
  confirmed: readonly T[], reject: (doc: T, reason: string, cleanKey: string) => void,
  requested?: ReadonlySet<string>,
): T[] {
  const present = new Set(confirmed.map(keyOf));
  const attached = new Set(confirmed.filter(({ file }) => file !== undefined).map(keyOf));
  return confirmed.filter((doc) => {
    const required = doc.requires;
    if (!required) return true;
    const clean = sourceKey(doc.dealId, required.docId);
    if (requested && !requested.has(clean)) return true;
    if ((required.attach || requested !== undefined ? attached : present).has(clean)) return true;
    reject(doc,
      `Comparison ${required.dependent} was not read because its clean draft ${required.name} is unavailable.`, clean);
    return false;
  });
}

/** #417: A listed clean draft cannot stand in for an attachment requested by a correction. */
export function correctionPreparation(
  preparation: Preparation, requested: readonly SourceRef[], using: readonly SourceRef[],
): Preparation {
  const missing = new Map(preparation.missing);
  const requestedKeys = new Set(requested.map((source) => {
    const key = keyOf(source);
    const uploads = preparation.excluded?.get(key);
    if (uploads) missing.set(key, uploads.map(uploadNotice).join(' '));
    return key;
  }));
  const attached = new Set(using.map(keyOf));
  const available = preparation.sources.filter((source) => {
    const key = keyOf(source);
    return !missing.has(key) && !preparation.excluded?.has(key) && (!requestedKeys.has(key) || attached.has(key));
  });
  sourcesWithCleanDrafts(available, (source, why, clean) => {
    const cause = missing.get(clean);
    missing.set(keyOf(source), cause === undefined ? why : `${why} ${cause}`);
  }, requestedKeys);
  return { ...preparation, missing, excluded: undefined };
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
