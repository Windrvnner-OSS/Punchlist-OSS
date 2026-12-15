import type { DocPlace, DocRecord } from './documents';
import type { DraftFamily, DraftRef } from '../ports';
import { type Family, type FamilyDraft, type FamilyVersion, familyName } from './families';
import { asRecord, asStableData } from './documentData';
import { shownFolder, shownPath } from './roomPath';

interface DraftClue { kind: string; text: string }

function appendTimes(clues: DraftClue[], record: DocRecord): void {
  for (const place of [record, ...(record.copies ?? [])]) {
    for (const times of Object.values(place.times ?? {})) {
      for (const [kind, time] of Object.entries(times)) {
        clues.push({ kind, text: new Date(time).toISOString() });
      }
    }
  }
}

/** Apply links before projecting a family onto the documents the model may see (#1802). */
export function visibleFamily(family: Family, hidden: { has(docId: string): boolean }): Family {
  const drafts = family.drafts.filter(({ docId }) => !hidden.has(docId));
  const versions = family.versions?.flatMap((version) => {
    const renditions = version.renditions.filter((id) => !hidden.has(id));
    if (!renditions.length) return [];
    const attachments = version.attachments?.filter((id) => !hidden.has(id));
    const backing = version.backing && hidden.has(version.backing.original ?? '')
      ? { scope: version.backing.scope, original: null } : version.backing;
    return [{ ...version, renditions, attachments, backing }];
  });
  const sameVersions = versions?.length === family.versions?.length && versions?.every((version, index) => {
    const previous = family.versions?.[index];
    return version.renditions.length === previous?.renditions.length
      && version.attachments?.length === previous?.attachments?.length && version.backing === previous?.backing;
  });
  if (drafts.length === family.drafts.length && (!versions || sameVersions)) return family;
  const selectedDocId = drafts.some(({ docId }) => docId === family.selectedDocId) ? family.selectedDocId : null;
  const latestVersionId = versions?.find(({ id }) => id === family.latestVersionId)?.id;
  return {
    ...family, drafts, versions, selectedDocId, chosen: family.chosen && selectedDocId !== null,
    latestVersionId,
    lastCompleteVersionId: versions?.find(({ id }) => id === family.lastCompleteVersionId)?.id,
    name: familyName(drafts),
  };
}

export function latestFamilyVersion(family: Family): FamilyVersion | undefined {
  return family.versions?.find(({ id }) => id === family.latestVersionId);
}

export function backingLabel(scope: 'full' | 'partial'): string {
  return scope === 'full' ? 'Latest by evidence — full comparison, no clean later draft'
    : 'Latest known — partial comparison, no clean later draft';
}

/** #1801: A live sibling rendition still supplies the wanted version. */
export function missingWantedVersion(family: Family): FamilyVersion | undefined {
  const selected = family.selectedDocId;
  const wanted = selected === null
    ? family.versions?.find(({ id }) => id === family.missingLatestVersionId)
    : family.versions?.find(({ renditions }) => renditions.includes(selected))
      // A linked family without a stored decision treats each draft as its own version.
      ?? { id: selected, renditions: [selected], completeness: 'complete' };
  if (!wanted?.renditions.length) return undefined;
  const gone = new Set(family.drafts.filter(({ gone }) => gone).map(({ docId }) => docId));
  return wanted.renditions.every((id) => gone.has(id)) ? wanted : undefined;
}

/** The gone draft the notice names and sits on: the chosen one, else the version's first rendition. */
function noticeDocId(family: Family, wanted: FamilyVersion): string {
  return family.selectedDocId !== null && wanted.renditions.includes(family.selectedDocId)
    ? family.selectedDocId : wanted.renditions[0];
}

export function missingNotice(
  family: Family, handle: (draft: FamilyDraft) => string = ({ name }) => name,
): string | undefined {
  const wanted = missingWantedVersion(family);
  if (!wanted) return undefined;
  const missing = family.drafts.find(({ docId }) => docId === noticeDocId(family, wanted));
  if (!missing) return undefined;
  const current = family.drafts.find(({ current }) => current);
  const status = current ? `"${handle(current)}" is now current` : 'no draft is current';
  return `"${handle(missing)}" is no longer in the room; ${status}.`;
}

function currentClue(family: Family, handle: (id: string) => string): string {
  if (family.chosen) return `Current chosen: ${handle(family.selectedDocId!)}`;
  // #1801: the same trigger as the notice, so the model text never says a live draft is gone
  const missing = missingWantedVersion(family);
  if (missing && family.linked) {
    return 'Current version is the most recent remaining draft; the chosen draft is no longer in the room.';
  }
  if (missing && family.selectedDocId === null) {
    return 'Current version is the next newest by evidence; the newest draft is no longer in the room.';
  }
  return 'Current version is newest by evidence.';
}

function latestClues(family: Family, handle: (id: string) => string): string[] {
  const latest = latestFamilyVersion(family);
  if (!latest) {
    const linkedFallback = family.linked && !family.chosen && family.drafts.some(({ current }) => current);
    return linkedFallback ? [currentClue(family, handle)] : [];
  }
  const current = latest.renditions.map(handle).join(', ');
  const complete = family.versions?.find(({ id }) => id === family.lastCompleteVersionId);
  return [
    currentClue(family, handle),
    `Current renditions: ${current}`,
    ...(latest.backing ? [
      backingLabel(latest.backing.scope), `Last complete: ${complete?.renditions.map(handle).join(', ') ?? 'unknown'}`,
    ] : []),
  ];
}

/** The clues are as recorded. Grouping and display assign them no order of importance (#1802). */
function draftClues(draft: FamilyDraft, record?: DocRecord, room = 'Attachments'): DraftClue[] {
  const clues: DraftClue[] = [
    { kind: 'File name', text: record?.name ?? draft.name },
    { kind: 'Folder', text: record ? shownFolder(record, room) : draft.folder },
  ];
  for (const [kind, stated] of Object.entries(record?.stated ?? {})) {
    clues.push({ kind: `Stated ${kind} (model reading, p. ${stated.page})`, text: stated.quote });
  }
  if (record) appendTimes(clues, record);
  for (const [kind, text] of Object.entries(record?.properties ?? {})) {
    clues.push({ kind: `Property ${kind}`, text });
  }
  return clues;
}

function missingDraft(draft: FamilyDraft, selected: string | null, hasCurrent: boolean): string {
  if (!draft.gone) return '';
  if (draft.docId === selected) {
    return `the current draft ${draft.name} is no longer in the room; `
      + (hasCurrent ? 'the most recent remaining draft is current'
        : 'work out the most recent of the drafts that remain');
  }
  return `${draft.name} was in this family and is no longer in the room`;
}

export function familyBlock(
  family: Family, records: ReadonlyMap<string, DocRecord>, handle: (docId: string) => string, room?: string,
): string {
  const heading = [
    // The name comes from file names, so it is fenced as document data like every other document-derived text.
    `Draft family:\n${asStableData(family.name, 'family name')}`,
    'Consider all the evidence listed for each draft. Some clues may be missing.',
    ...latestClues(family, handle),
  ];
  for (const draft of family.drafts) heading.push(draftEntry(family, draft, records, handle, room));
  return heading.join('\n');
}

/** One draft as a record whose code is its own handle, so the model sees that id once (#2020). */
function draftEntry(
  family: Family, draft: FamilyDraft, records: ReadonlyMap<string, DocRecord>,
  handle: (docId: string) => string, room?: string,
): string {
  const record = records.get(draft.docId);
  const path = record ? shownPath(record, room ?? 'Attachments') : draft.path;
  const chosen = family.chosen && draft.docId === family.selectedDocId ? ' (current chosen)' : '';
  const lines = [`${path}${chosen}`];
  const hasCurrent = family.latestVersionId !== undefined
    || (draft.docId === family.selectedDocId && family.drafts.some(({ current }) => current));
  const missing = missingDraft(draft, family.selectedDocId, hasCurrent);
  if (missing) lines.push(`  ${missing}`);
  for (const { kind, text } of draftClues(draft, record, room)) lines.push(`  ${kind}: ${text}`);
  return asRecord(handle(draft.docId), lines.join('\n'));
}

function historyDrafts(family: Family) {
  const wanted = missingWantedVersion(family);
  const missingId = wanted && noticeDocId(family, wanted);
  const notice = missingId === undefined ? undefined : missingNotice(family);
  // every gone draft says so; the newest or chosen one also says what is current now (#1801)
  const goneSaid = ({ name }: FamilyDraft) => `"${name}" is no longer in the room.`;
  // one row stands for a version, so it also says which of the version's other renditions are gone
  const noticeFor = (draft: FamilyDraft, members: readonly FamilyDraft[] = []) => {
    const own = draft.docId === missingId && notice ? [notice] : draft.gone ? [goneSaid(draft)] : [];
    const others = members.filter(({ docId, gone }) => gone && docId !== draft.docId).map(goneSaid);
    const said = [...own, ...others];
    return said.length ? { notice: said.join(' ') } : {};
  };
  if (!family.versions) return family.drafts.map((draft) => ({ draft, ...noticeFor(draft) }));
  const drafts = new Map(family.drafts.map((draft) => [draft.docId, draft]));
  return family.versions.flatMap((version) => {
    const members = version.renditions.map((id) => drafts.get(id)).filter((draft) => draft !== undefined);
    // #1801: A missing chosen rendition shows its live sibling, and shows itself only when none is live.
    const draft = members.find(({ docId, gone }) => docId === family.selectedDocId && !gone)
      ?? members.find(({ gone }) => !gone)
      ?? members.find(({ docId }) => docId === missingId)
      ?? members.find(({ docId }) => docId === family.selectedDocId) ?? members[0];
    return draft ? [{
      draft,
      ...noticeFor(draft, members),
      renditionIds: version.renditions,
      attachmentIds: version.attachments ?? [],
      completeness: version.completeness,
      comparisonScope: version.backing?.scope,
    }] : [];
  });
}

function listedFamily(
  family: Family, byId: ReadonlyMap<string, DocRecord>,
  view: { closed: ReadonlyMap<string, string>; room: string; placeOf: (record: DocRecord) => DocPlace | undefined },
): DraftFamily {
  return {
    name: family.name, mode: family.linked ? 'linked' : 'auto',
    drafts: historyDrafts(family).map(({ draft, ...version }) => {
      const record = byId.get(draft.docId)!;
      const clues = draftClues(draft, view.closed.has(draft.docId) ? undefined : record, view.room);
      return {
        ...version, docId: draft.docId, path: shownPath(view.placeOf(record) ?? record, view.room),
        current: draft.current, gone: draft.gone, clues,
      };
    }),
  };
}

/** The family listing the catalog returns: each draft with its path as the deal shows it, flags and clues (#1804). */
export function familyListing(
  families: readonly Family[], byId: ReadonlyMap<string, DocRecord>,
  view: { closed: ReadonlyMap<string, string>; room: string; placeOf: (record: DocRecord) => DocPlace | undefined },
): DraftFamily[] {
  return families.map((family) => listedFamily(family, byId, view));
}

/** The drafts of one family as reading mode lists them (#1802). */
export function familyDraftRefs(
  family: Family, byId: ReadonlyMap<string, DocRecord>,
  view: { closed: ReadonlyMap<string, string>; room: string },
): DraftRef[] {
  return historyDrafts(family).map(({ draft, ...version }) => {
    const record = byId.get(draft.docId)!;
    return {
      ...version, doc: record.name, docId: draft.docId, folder: shownFolder(record, view.room),
      date: view.closed.has(draft.docId) ? null : draft.date,
      current: draft.current, gone: draft.gone,
      clues: draftClues(draft, view.closed.has(draft.docId) ? undefined : record, view.room),
    };
  });
}
