import type { SheetPreview } from '../ports';
import { fail, ok } from '../domain/result';
import { findSheet } from '../domain/sheets';
import { int } from './lenient';

/** Only accept mappings to headings that are really in the cited row. */
function layoutFields(reply: unknown, headings: string[], requested: string[]): Record<string, string> {
  const fields: Record<string, string> = {};
  if (!reply || typeof reply !== 'object') return fields;
  const present = new Set(headings.map((heading) => heading.trim()));
  for (const [field, value] of Object.entries(reply)) {
    if (!requested.includes(field) || typeof value !== 'string') continue;
    const heading = value.trim();
    if (present.has(heading)) fields[field] = heading;
  }
  return fields;
}

export type LayoutReply = { sheet?: unknown; headerRow?: unknown; fields?: unknown };

export function validatedLayout(reply: LayoutReply | null, sheets: SheetPreview[], requested: string[]) {
  const headerRow = int(reply?.headerRow);
  const noTable = () => fail({ kind: 'failed', message: 'No table found' });
  if (typeof reply?.sheet !== 'string' || headerRow === null) return noTable();
  const sheet = findSheet(sheets, reply.sheet, ({ name }) => name);
  const row = sheet?.rows[headerRow - sheet.first];
  if (!sheet || !row) return noTable();
  const fields = layoutFields(reply.fields, row, requested);
  return Object.keys(fields).length ? ok({ sheet: sheet.name, headerRow, fields }) : noTable();
}
