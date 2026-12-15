/**
 * Bringing in a checklist from a spreadsheet, as pure functions over the table the SpreadsheetCodec read:
 * which column holds the items and which their section, the rows as items, and the items worded the same.
 */
import { key, type ListItem } from './checklist';

export type ChecklistWording = { text: string; parts?: never } | { parts: string[]; text?: never };
export type ChecklistRewording = { at: number } & ChecklistWording;

export function validChecklistParts(parts: unknown[], original: string): parts is string[] {
  return parts.length >= 2 && parts.every((part) =>
    typeof part === 'string' && !!part.trim() && part.trim() !== original.trim());
}

export interface ChecklistMapping { item: number | null; section: number | null; subsection?: number | null }

/** #1895: The headings shared by the export and the exact-template reader. */
export function checklistTemplateHeadings(hasSubsections: boolean) {
  return hasSubsections ? ['No.', 'Section', 'Subsection', 'Request'] : ['No.', 'Section', 'Request'];
}

function checklistColumnItem(row: string[], column: number | null) {
  const text = column === null ? '' : String(row[column] ?? '');
  return key(text) ? text : null;
}

function rowGroup(row: string[], mapping: ChecklistMapping, previous: { section: string; subsection: string }) {
  const sectionCell = mapping.section === null ? '' : row[mapping.section] ?? '';
  const subsectionCell = mapping.subsection == null ? '' : row[mapping.subsection] ?? '';
  const newSection = !!key(sectionCell) && key(sectionCell) !== key(previous.section);
  const section = newSection ? sectionCell : previous.section;
  const subsection = key(subsectionCell) ? subsectionCell : newSection ? '' : previous.subsection;
  return { section, subsection };
}

/**
 * The rows as items: the item column's wording exactly as the file has it, with the section column's heading when
 * there is one. A row whose item cell is empty is left out and counted. A section column that is filled only on the first row of each
 * section (as such lists are often laid out) gives its heading to the rows under it. A subsection column does the same
 * within its section: a new section starts with no subsection.
 */
export function prepareChecklist(rows: string[][], mapping: ChecklistMapping) {
  const items: ListItem[] = [];
  const omitted: number[] = [];
  let group = { section: '', subsection: '' };
  for (const [at, row] of rows.entries()) {
    group = rowGroup(row, mapping, group);
    const { section, subsection } = group;
    const text = checklistColumnItem(row, mapping.item);
    if (text === null) {
      omitted.push(at);
      continue;
    }
    items.push({ text, ...(section ? { section } : {}), ...(subsection ? { subsection } : {}) });
  }
  return { items, skipped: omitted.length, omitted };
}

/** #1896: Blank group cells mean no group, and a section with no request is padding. */
export function prepareChecklistTemplate(rows: string[][], mapping: ChecklistMapping) {
  const cell = (row: string[], column?: number | null) => column == null ? '' : row[column] ?? '';
  const items: ListItem[] = [];
  const omitted: number[] = [];
  for (const [at, row] of rows.entries()) {
    const text = checklistColumnItem(row, mapping.item) ?? '';
    const section = cell(row, mapping.section);
    const subsection = cell(row, mapping.subsection);
    if (text) items.push({ text, ...(section ? { section } : {}), ...(subsection ? { subsection } : {}) });
    else if (!section) omitted.push(at);
  }
  return { items, skipped: rows.length - items.length, omitted };
}

const templateItemKey = ({ text, section, subsection }: ListItem) =>
  JSON.stringify([text, section ?? '', subsection ?? '']);

/** #1896: Keep earlier wording by exact text. For repeated text, distinguish rows by their exact groups and order. */
export function keepChecklistTemplateWording(items: ListItem[], current: ListItem[] = []) {
  const byText = new Map<string, ListItem | null>();
  const byGroup = new Map<string, ListItem[]>();
  for (let at = current.length - 1; at >= 0; at--) {
    const item = current[at];
    byText.set(item.text, byText.has(item.text) ? null : item);
    const group = templateItemKey(item);
    const same = byGroup.get(group) ?? [];
    same.push(item);
    byGroup.set(group, same);
  }
  return items.map((item) => {
    const before = byText.get(item.text) ?? byGroup.get(templateItemKey(item))?.pop();
    return before?.was === undefined ? item : { ...item, was: before.was };
  });
}

/** Items worded the same (by key: only capitals and accents do not count), as groups of their places, each in order. */
export function sameWording(items: { text: string }[]): number[][] {
  const by = new Map<string, number[]>();
  items.forEach((it, i) => { const k = key(it.text); const l = by.get(k) ?? []; l.push(i); by.set(k, l); });
  return [...by.values()].filter((g) => g.length > 1);
}

type SourceItem = Pick<ListItem, 'text' | 'section' | 'subsection'>;

const wordingGroup = (item: SourceItem) => templateItemKey({ ...item, text: key(item.text) });

function indexSavedWording(before: Pick<ListItem, 'text' | 'section' | 'subsection' | 'was'>[]) {
  const byGroup = new Map<string, string[]>();
  const byText = new Map<string, string | null>();
  for (const item of before) {
    if (!item.was || key(item.was) === key(item.text)) continue;
    const group = wordingGroup({ ...item, text: item.was });
    const parts = byGroup.get(group) ?? [];
    parts.push(item.text);
    byGroup.set(group, parts);
    const original = key(item.was);
    const seen = byText.get(original);
    if (seen === undefined) byText.set(original, item.text);
    else if (seen !== null && key(seen) !== key(item.text)) byText.set(original, null);
  }
  return { byGroup, byText };
}

/** Replay a split only when one source row accounts for the saved wordings in its group. */
function savedWording(parts: string[], repeated: boolean): ChecklistWording | undefined {
  const text = parts[0];
  if (parts.every((part) => key(part) === key(text))) return { text };
  if (!repeated) return { parts };
}

/**
 * Replay the wording taken last time for rows that still read as the source did, including ordered split parts.
 * If the list already holds a row's wording, that current wording wins.
 */
export function earlierRewordings(
  items: SourceItem[], before: Pick<ListItem, 'text' | 'section' | 'subsection' | 'was'>[] | undefined,
): ChecklistRewording[] {
  const { byGroup, byText } = indexSavedWording(before ?? []);
  const current = new Set((before ?? []).map((item) => key(item.text)));
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const item of items) {
    const group = wordingGroup(item);
    if (seen.has(group)) repeated.add(group);
    seen.add(group);
  }
  return items.flatMap((item, at) => {
    const original = key(item.text);
    if (current.has(original)) return [];
    const group = wordingGroup(item);
    const parts = byGroup.get(group);
    const text = byText.get(original);
    const wording = parts ? savedWording(parts, repeated.has(group)) : text ? { text } : undefined;
    return wording ? [{ at, ...wording }] : [];
  });
}
