/** Keep an imported file as the deal's Q&A log, recording what it holds (#1628). */
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';
import { IMPORT_FIELDS } from '../../domain/importExport';
import { ok } from '../../domain/result';
import { keepImportedLog, logChoice, logOf } from '../qaLog';

const importFields = IMPORT_FIELDS.map(([field]) => field);

export const KeepImportedQaLog = defineAction({
  name: 'KeepImportedQaLog',
  description: 'Keep an imported Excel file as the deal\'s Q&A log, or update where it is kept; returns the log',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal the file was imported into'),
    path: z.string().describe('Where the imported file is on disk'),
    sheet: z.string().describe('The sheet the questions were read from'),
    headerRow: z.number().describe('The row of the sheet that holds the column headings, counted from 1'),
    columns: z.array(z.string()).describe('The headings of the sheet\'s columns, in order'),
    cols: z.array(z.number()).optional().describe('The sheet column of each heading, when it is not 0, 1, 2 and so on'),
    mapping: z.record(z.enum(importFields), z.number().nullable().describe('The column holding this field, or null'))
      .describe('For each question field, the index of the column that holds it, or null when no column does'),
    make: z.boolean().describe('Whether a file that is not yet the deal\'s log becomes its log'),
    rows: z.array(z.array(z.string()).describe('The cells of one row')).describe('The rows the import read'),
  }),
  async run(store, input) {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    const { dealId, ...imported } = input;
    const kept = await keepImportedLog(store, dealId, imported);
    if (!kept.ok) return kept;
    // Nothing was kept when the file is not the deal's log, whatever log the deal already has.
    const log = logChoice(store, dealId, input.path) === 'same' ? logOf(store, dealId) : undefined;
    return ok({ log: log ? { name: log.name, file: log.file, folder: log.folder } : null });
  },
});
