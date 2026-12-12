import { z } from 'zod';
import { fail, ok, rejected } from '../../domain/result';
import { defineAction } from '../action';
import { keepImportedLog, logChoice } from '../qaLog';
import { intakeSource } from '../intakeFile';
import { readImportFile, settleLayout } from '../transfer';
import { ImportPath } from './importParts';
import { loadedDeal } from './loadedDeal';
import { mappedQaColumns, qaPathRefusal } from './qaImportPath';

export const KeepImportedLog = defineAction({
  name: 'KeepImportedLog',
  description: 'Adopt a spreadsheet as the deal’s Q&A log. For example, log --adopt --path C:\\Deal\\Questions.xlsx.',
  confirms: false,
  output: z.object({ path: ImportPath }),
  input: z.object({
    dealId: z.string().min(1).describe('The deal that will use the file as its log'),
    path: ImportPath,
  }),
  async run(store, input) {
    const { dealId, path } = input;
    const ready = await loadedDeal(store, dealId);
    if (!ready.ok) return ready;
    const taken = qaPathRefusal(store, dealId, path);
    if (taken) return fail(rejected(taken));
    if (!logChoice(store, dealId, path)) {
      return fail(rejected('This file cannot be kept as the deal’s Q&A log'));
    }
    const read = await readImportFile(store, intakeSource(input), { preserveWhitespace: true });
    if (!read.ok) return read;
    const settledRead = await settleLayout(store, read.value);
    if (!settledRead.ok) return settledRead;
    const mapping = mappedQaColumns(settledRead.value, {});
    if (!mapping.ok) return mapping;
    if (!logChoice(store, dealId, path)) {
      return fail(rejected('This file cannot be kept as the deal’s Q&A log'));
    }
    const table = { ...settledRead.value, path, mapping: mapping.value, make: true };
    const kept = await keepImportedLog(store, dealId, table);
    return kept.ok ? ok({ path }) : kept;
  },
});
