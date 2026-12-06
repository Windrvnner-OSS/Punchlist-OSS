/**
 * Bringing in a checklist from a spreadsheet, as pure functions over the table the SpreadsheetCodec read:
 * which column holds the items and which their section, the rows as items, and the items worded the same.
 */
import { key, type ListItem } from './checklist';

export interface ChecklistMapping { item: number | null; section: number | null; subsection?: number | null }

/** #1895: The headings shared by the export and the exact-template reader. */
export function checklistTemplateHeadings(hasSubsections: boolean) {
  return hasSubsections ? ['No.', 'Section', 'Subsection', 'Request'] : ['No.', 'Section', 'Request'];
}

const squash = (c: string) => String(c ?? '').toLowerCase().replace(/[^a-z]/g, '');
const ITEM_HEADINGS = ['item', 'items', 'checklistitem', 'requirement', 'requirements', 'description', 'diligenceitem', 'request', 'requested', 'documentrequested', 'question', 'check', 'criterion', 'criteria', 'condition', 'text'];
const SECTION_HEADINGS = ['section', 'area', 'category', 'workstream', 'topic', 'heading', 'group', 'subject'];
const SUBSECTION_HEADINGS = ['subsection', 'subsections', 'subarea', 'subcategory', 'subtopic', 'subheading', 'subgroup'];

/**
 * Which column holds the items, and which their section and subsection headings: each is the first column whose
 * heading is one of the known names, or none, for the person to choose. Nothing is guessed from the cells.
 */
export function suggestChecklistColumns(columns: string[]): ChecklistMapping {
  const find = (names: string[]) => {
    const at = columns.findIndex((column) => names.includes(squash(column)));
    return at < 0 ? null : at;
  };
  return { item: find(ITEM_HEADINGS), section: find(SECTION_HEADINGS), subsection: find(SUBSECTION_HEADINGS) };
}

export function checklistColumnItem(row: string[], column: number | null) {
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
export function prepareChecklist(rows: string[][], mapping: ChecklistMapping): { items: ListItem[]; skipped: number } {
  const items: ListItem[] = [];
  let skipped = 0;
  let group = { section: '', subsection: '' };
  for (const row of rows) {
    group = rowGroup(row, mapping, group);
    const { section, subsection } = group;
    const text = checklistColumnItem(row, mapping.item);
    if (text === null) {
      skipped++;
      continue;
    }
    items.push({ text, ...(section ? { section } : {}), ...(subsection ? { subsection } : {}) });
  }
  return { items, skipped };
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

/** Items worded the same (by key: case, spacing and a final period do not count), as groups of their places, each in order. */
export function sameWording(items: { text: string }[]): number[][] {
  const by = new Map<string, number[]>();
  items.forEach((it, i) => { const k = key(it.text); const l = by.get(k) ?? []; l.push(i); by.set(k, l); });
  return [...by.values()].filter((g) => g.length > 1);
}

/**
 * The rewordings a person took when this list was last brought in, for the rows of the file that still read as they did
 * then: each row whose wording matches an item's `was` (by key) and not already its new wording, with that new
 * wording. A row that matches no earlier rewording is left to the model's suggestions, if any.
 */
export function earlierRewordings(
  items: { text: string }[], before: { text: string; was?: string }[] | undefined,
): { at: number; text: string }[] {
  // a row the file had twice (in two sections), reworded alike, left the same wording twice: that is one rewording
  const by = new Map<string, string>();
  // a row that an earlier list saved as several different parts has no single rewording to offer: it stays as the file
  // has it, so that no saved part is dropped from the import
  const several = new Set<string>();
  for (const it of before ?? []) {
    if (!it.was || key(it.was) === key(it.text)) continue;
    const seen = by.get(key(it.was));
    if (seen !== undefined && key(seen) !== key(it.text)) several.add(key(it.was));
    if (seen === undefined) by.set(key(it.was), it.text);
  }
  // a row that reads exactly as an item the list holds now is that item, not an old wording of another
  const current = new Set((before ?? []).map((it) => key(it.text)));
  return items.flatMap((it, at) => {
    const text = several.has(key(it.text)) || current.has(key(it.text)) ? undefined : by.get(key(it.text));
    return text === undefined ? [] : [{ at, text }];
  });
}
