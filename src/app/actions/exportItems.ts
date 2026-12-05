import { z } from 'zod';
import { checklistTemplateHeadings } from '../../domain/checklistImport';
import type { ListItem } from '../../domain/checklist';
import { EXCEL_CELL_MAX } from '../../domain/importExport';
import { fail, ok, rejected } from '../../domain/result';
import { defineAction } from '../action';
import { checklistDestination, checklistDestinationRefusal } from '../checklistReview';
import { saveSheet } from '../transfer';
import { ChecklistDestinationInput } from './checklistReview';

const PADDING_ROWS = 5;

/** #1895: Keep list order and leave room after the last occurrence of each named section. */
function checklistSheet(items: ListItem[]) {
  const hasSubsections = items.some(({ subsection }) => !!subsection);
  const headings = checklistTemplateHeadings(hasSubsections);
  const table: (string | number)[][] = [headings];
  const lastInSection = new Map<string, number>();
  items.forEach(({ section }, at) => {
    if (section) lastInSection.set(section, at);
  });
  const oversized: string[] = [];
  items.forEach(({ text, section = '', subsection = '' }, at) => {
    const cells = hasSubsections ? [section, subsection, text] : [section, text];
    cells.forEach((cell, column) => {
      if (cell.length > EXCEL_CELL_MAX) oversized.push(`Item ${at + 1} (${headings[column + 1]})`);
    });
    table.push([at + 1, ...cells]);
    if (lastInSection.get(section) === at) {
      for (let row = 0; row < PADDING_ROWS; row++) {
        table.push(hasSubsections ? ['', section, '', ''] : ['', section, '']);
      }
    }
  });
  return { table, oversized };
}

export const ExportItems = defineAction({
  name: 'ExportItems',
  description: 'Write a master checklist list to an importable spreadsheet and return its path and item count',
  confirms: false,
  input: ChecklistDestinationInput.extend({
    to: z.string().min(1).describe('The full destination path'),
  }),
  async run(store, input) {
    const target = checklistDestination(store, input);
    const refused = checklistDestinationRefusal(target);
    if (refused) return fail(rejected(refused));
    if (!target.replaces) return fail({ kind: 'notFound', message: 'Checklist list not found' });
    const { items } = target.replaces;
    const { table, oversized } = checklistSheet(items);
    if (oversized.length) {
      return fail(rejected(`Over the Excel cell limit of ${EXCEL_CELL_MAX} characters: ${oversized.join(', ')}`));
    }
    const written = await saveSheet(store, input, 'Checklist', table, items.map((_, at) => String(at + 1)));
    return written.ok ? ok({ path: written.value.path, rows: written.value.rows }) : written;
  },
});
