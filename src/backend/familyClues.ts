import type { DocPlace, DocRecord } from './documents';
import type { DraftFamily, DraftRef } from '../ports';
import type { Family, FamilyDraft } from './families';
import { shownFolder, shownPath } from './roomPath';

export interface DraftClue { kind: string; text: string }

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
  if (drafts.length === family.drafts.length) return family;
  const chosen = drafts.find(({ current }) => current);
  const selectedDocId = drafts.some(({ docId }) => docId === family.selectedDocId) ? family.selectedDocId : null;
  return {
    ...family, drafts, selectedDocId, chosen: !!chosen,
    name: chosen?.name ?? drafts.map(({ name }) => name).join(' / '),
  };
}

/** The clues are as recorded. Grouping and display assign them no order of importance (#1802). */
export function draftClues(draft: FamilyDraft, record?: DocRecord, room = 'Attachments'): DraftClue[] {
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

function missingDraft(draft: FamilyDraft, selected: string | null): string {
  if (!draft.gone) return '';
  if (draft.docId === selected) {
    return `the current draft ${draft.name} is no longer in the room; `
      + 'work out the most recent of the drafts that remain';
  }
  return `${draft.name} was in this family and is no longer in the room`;
}

export function familyBlock(
  family: Family, records: ReadonlyMap<string, DocRecord>, handle: (docId: string) => string, room?: string,
): string {
  const heading = [
    `Draft family: ${family.name}`,
    'Use the file name, folder, and stated version and date together. No main clue outranks another.',
    'The file times and properties are supporting clues. Some clues may be missing.',
  ];
  for (const draft of family.drafts) {
    const record = records.get(draft.docId);
    const path = record ? shownPath(record, room ?? 'Attachments') : draft.path;
    heading.push(`  ${handle(draft.docId)}: ${path}${draft.current ? ' (current chosen)' : ''}`);
    const missing = missingDraft(draft, family.selectedDocId);
    if (missing) heading.push(`    ${missing}`);
    for (const { kind, text } of draftClues(draft, record, room)) {
      heading.push(`    ${kind}: ${text}`);
    }
  }
  return heading.join('\n');
}

/** The family listing the catalog returns: each draft with its path as the deal shows it, flags and clues (#1804). */
export function familyListing(
  families: readonly Family[], byId: ReadonlyMap<string, DocRecord>,
  view: { closed: ReadonlyMap<string, string>; room: string; placeOf: (record: DocRecord) => DocPlace | undefined },
): DraftFamily[] {
  return families.map(({ name, linked, drafts }) => ({
    name, mode: linked ? 'linked' : 'auto',
    drafts: drafts.map((draft) => {
      const record = byId.get(draft.docId)!;
      return {
        docId: draft.docId, path: shownPath(view.placeOf(record) ?? record, view.room),
        current: draft.current, gone: draft.gone,
        clues: draftClues(draft, view.closed.has(draft.docId) ? undefined : record, view.room),
      };
    }),
  }));
}

/** The drafts of one family as reading mode lists them (#1802). */
export function familyDraftRefs(
  family: Family, byId: ReadonlyMap<string, DocRecord>,
  view: { closed: ReadonlyMap<string, string>; room: string },
): DraftRef[] {
  return family.drafts.map((draft) => {
    const record = byId.get(draft.docId)!;
    return {
      doc: record.name, docId: draft.docId, date: draft.date, folder: shownFolder(record, view.room),
      current: draft.current, gone: draft.gone,
      clues: draftClues(draft, view.closed.has(draft.docId) ? undefined : record, view.room),
    };
  });
}
