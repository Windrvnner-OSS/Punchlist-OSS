import { z } from 'zod';
import { AcceptedMatch, lineOf } from '../../domain/qaMatch';
import { describeCellChange } from '../../domain/importedCells';
import { sha256 } from '../../domain/sha256';
import { plainCited } from '../../domain/citedValue';
import { ImportedColumn, type Operation, type Question } from '../../domain/model';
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
const appliedRow = rowIdentity.extend({
  outcome: z.enum(['new', 'updated', 'restored', 'unchanged', 'waiting']),
  questionId: z.string(), n: z.number(), rev: z.number(),
  changes: z.array(change.omit({ n: true, spacing: true })),
  importedCells: z.record(z.string(), z.string()).optional(),
  importedColumns: z.array(ImportedColumn).optional(),
  reason: z.string().optional(),
});
const skippedOutcome = skippedRow.merge(rowIdentity).extend({ outcome: z.literal('skipped'), reason: z.string() });

const fieldShape = ImportQuestionsInput.shape.rows.element.omit({ line: true, cells: true, columns: true }).shape;
const fields = Object.keys(fieldShape) as (keyof typeof fieldShape)[];

function fieldValue(question: Question | undefined, field: typeof fields[number]) {
  if (!question) return '';
  return field === 'response' ? plainCited(question.response) : String(question[field]);
}

function appliedChanges(before: Question | undefined, after: Question) {
  const changes = fields.flatMap((field): { field: string; from: string; to: string }[] => {
    const from = fieldValue(before, field);
    const to = fieldValue(after, field);
    return from === to ? [] : [{ field, from, to }];
  });
  const cells = before && describeCellChange(before, after);
  if (cells) changes.push({ field: 'Other log cells', ...cells });
  return changes;
}

export function appliedRows(
  input: Pick<ImportInput, 'rows' | 'skippedRows'>, plan: ImportPlan, results: Operation['results'],
): (z.infer<typeof appliedRow> | z.infer<typeof skippedOutcome>)[] {
  const rows = plan.rowSteps.map(({ before, after, restored, reason }, index): z.infer<typeof appliedRow> => ({
    rowHandle: `${plan.rowDigest}:${index}`,
    line: lineOf(input.rows[index], index),
    outcome: reason ? 'waiting' : restored ? 'restored' : !before ? 'new' : before === after ? 'unchanged' : 'updated',
    questionId: after.id,
    n: after.n,
    rev: results?.[`question/${after.id}`]?.rev ?? after.rev,
    changes: reason ? [] : appliedChanges(before, after),
    importedCells: after.importedCells,
    importedColumns: after.importedColumns,
    reason,
  }));
  const skipped = input.skippedRows ?? [];
  const skippedDigest = sha256(JSON.stringify([plan.rowDigest, skipped]));
  const skippedOutcomes = skipped.map((row, index): z.infer<typeof skippedOutcome> => ({
    ...row, rowHandle: `${skippedDigest}:skipped:${index}`, outcome: 'skipped', reason: 'No question text',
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
