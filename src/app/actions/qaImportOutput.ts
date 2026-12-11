import { z } from 'zod';
import { AcceptedMatch } from '../../domain/qaMatch';
import { sha256 } from '../../domain/sha256';
import { ImportedColumn, type Operation } from '../../domain/model';
import type { State } from '../state';
import { importOutcomeRows } from '../transfer';
import { ImportQuestionsInput, type ImportInput, type ImportPlan } from '../commands/importQuestions';

export const importLists = ['rows', 'changes', 'suggestions', 'unread', 'skipped'] as const;
const counts = { created: z.number(), updated: z.number(), restored: z.number() };

const change = z.object({
  n: z.number(), field: z.string(), from: z.string(), to: z.string(), spacing: z.literal(true).optional(),
});
const suggestion = AcceptedMatch.extend({
  line: z.number(), text: z.string(), n: z.number(), questionText: z.string(),
});
const row = z.object({
  line: z.number(), n: z.number(),
  outcome: z.enum(['updated', 'unchanged', 'restored', 'new', 'unmatched-with-suggestion', 'waiting']),
  changes: z.array(change), suggestion: suggestion.optional(),
  match: z.literal('same-text-and-blank-sender').optional(),
  input: ImportQuestionsInput.shape.rows.element.optional(),
  importedCells: z.record(z.string(), z.string()).optional(),
  importedColumns: z.array(ImportedColumn).optional(),
  reason: z.string().optional(),
});
const skippedRow = ImportQuestionsInput.shape.skippedRows.unwrap().element;

export const qaImportPreviewOutput = z.object({
  ...counts,
  previewId: z.string(),
  waiting: z.number(),
  list: z.enum(importLists),
  page: z.number(),
  pages: z.number(),
  total: z.number(),
  items: z.array(z.union([row, change, suggestion, z.string(), skippedRow])),
  file: z.string().optional(),
  sheets: z.array(z.string()).optional(),
  proposedByAi: z.boolean().optional(),
  skipped: z.number().optional(),
  badDates: z.number().optional(),
  unknownValues: z.number().optional(),
  // In-process reviewers can reuse the read without reopening the source.
  preparedRows: ImportQuestionsInput.shape.rows.optional(),
  unread: z.array(z.string()).optional(),
  source: z.object({
    path: z.string(), sheet: z.string(), headerRow: z.number(),
    mapping: z.record(z.string(), z.number().nullable()), columns: z.array(z.string()),
    cols: z.array(z.number()).optional(), rows: z.array(z.array(z.string())),
  }).optional(),
});

const rowIdentity = z.object({ line: z.number(), rowHandle: z.string() });
const appliedRow = row.extend({ rowHandle: z.string(), questionId: z.string(), rev: z.number() });
const skippedOutcome = skippedRow.merge(rowIdentity).extend({ outcome: z.literal('skipped') });

export function appliedRows(
  state: State, input: Pick<ImportInput, 'dealId' | 'rows' | 'skippedRows'>, plan: ImportPlan,
  results: Operation['results'],
): (z.infer<typeof appliedRow> | z.infer<typeof skippedOutcome>)[] {
  const rows = importOutcomeRows(state, input, plan).map((row, index): z.infer<typeof appliedRow> => {
    const { id, rev } = plan.rowSteps[index].after;
    return {
      ...row,
      input: input.rows[index],
      rowHandle: `${plan.rowDigest}:${index}`,
      questionId: id,
      rev: results?.[`question/${id}`]?.rev ?? rev,
    };
  });
  const skipped = input.skippedRows ?? [];
  const skippedDigest = sha256(JSON.stringify([plan.rowDigest, skipped]));
  const skippedOutcomes = skipped.map((row, index): z.infer<typeof skippedOutcome> => ({
    ...row, rowHandle: `${skippedDigest}:skipped:${index}`, outcome: 'skipped',
  }));
  return [...rows, ...skippedOutcomes].sort((first, second) => first.line - second.line);
}

export const qaImportApplyOutput = z.object({
  ...counts,
  opId: z.string().optional(),
  rows: z.array(z.union([appliedRow, skippedOutcome])),
  skippedRows: z.array(skippedRow),
  unread: z.array(z.string()).optional(),
  undo: z.object({ command: z.literal('undo imports'), handle: z.string(), count: z.number() }).optional(),
});
