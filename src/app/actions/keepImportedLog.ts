import { z } from 'zod';
import { QaLog } from '../../domain/model';
import { fail, ok, rejected } from '../../domain/result';
import { suggestMapping } from '../../domain/importExport';
import { defineAction } from '../action';
import { keepImportedLog, logChoice } from '../qaLog';
import { settled } from '../settled';
import { ImportPath } from './importParts';
import { loadedDeal } from './loadedDeal';
import { mappedQaColumns, QaColumnChoices, qaPathRefusal } from './qaImportPath';

const { sheet, headerRow } = QaLog.shape;

export const KeepImportedLog = defineAction({
  name: 'KeepImportedLog',
  description: 'Keep the previewed Q&A file as the deal’s log using the reviewed worksheet and columns',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal that will use the imported file as its log'),
    path: ImportPath,
    sheet,
    headerRow,
    columns: z.array(z.string()).describe('The headings from the reviewed table, in order'),
    cols: z.array(z.number().int().nonnegative()).optional()
      .describe('The corresponding worksheet column positions, counted from zero'),
    mapping: QaColumnChoices,
    rows: z.array(z.array(z.string())).describe('The cells as read from the reviewed table, in row order'),
  }),
  async run(store, input) {
    const ready = await loadedDeal(store, input.dealId);
    if (!ready.ok) return ready;
    const taken = qaPathRefusal(store, input.dealId, input.path);
    if (taken) return fail(rejected(taken));
    if (!logChoice(store, input.dealId, input.path)) {
      return fail(rejected('This file cannot be kept as the deal’s Q&A log'));
    }
    const { columns, cols, rows } = input;
    if ((cols && cols.length !== columns.length) || rows.some((row) => row.length !== columns.length)) {
      return fail(rejected('The reviewed rows and headings do not match'));
    }
    const table = { columns, mapping: suggestMapping(columns) };
    const mapping = mappedQaColumns(table, input.mapping);
    if (!mapping.ok) return mapping;
    const reviewed = { ...input, mapping: mapping.value, make: true };
    const kept = await settled(() => keepImportedLog(store, input.dealId, reviewed));
    return kept.ok ? ok({ path: input.path }) : kept;
  },
});
