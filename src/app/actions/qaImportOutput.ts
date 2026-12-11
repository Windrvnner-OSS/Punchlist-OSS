import { z } from 'zod';
import { AcceptedMatch } from '../../domain/qaMatch';
import { ImportQuestionsInput } from '../commands/importQuestions';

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

export const qaImportApplyOutput = z.object({
  ...counts,
  opId: z.string().optional(),
  skippedRows: z.array(skippedRow),
  unread: z.array(z.string()).optional(),
  undo: z.object({ command: z.literal('undo imports'), handle: z.string(), count: z.number() }).optional(),
});
