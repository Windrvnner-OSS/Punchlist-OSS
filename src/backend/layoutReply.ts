import type { SheetPreview } from '../ports';
import { fail, ok } from '../domain/result';
import { findSheet } from '../domain/sheets';
import { oneLine } from '../domain/whitespace';
import { int } from './lenient';

/** Only accept mappings to headings that are really in the cited row. */
function layoutFields(reply: unknown, headings: string[], requested: string[]): Record<string, string> {
  const fields: Record<string, string> = {};
  if (!reply || typeof reply !== 'object') return fields;
  // the model is shown each heading with its white space folded (spreadsheetLayoutPrompt), so it names it that way
  const present = new Map<string, string | null>();
  for (const heading of headings) {
    const folded = oneLine(heading);
    // two headings that fold to the same words cannot be told apart by the name the model gave
    present.set(folded, present.has(folded) ? null : heading.trim());
  }
  for (const [field, value] of Object.entries(reply)) {
    if (!requested.includes(field) || typeof value !== 'string') continue;
    const heading = present.get(oneLine(value));
    if (heading) fields[field] = heading;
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
  return ok({ sheet: sheet.name, headerRow, fields });
}
