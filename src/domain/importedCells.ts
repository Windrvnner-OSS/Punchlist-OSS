import { key } from './checklist';
import { responseOrigin, STATUS_LABEL, type ImportRow } from './importExport';
import type { Question } from './model';
import { namesMatch } from './names';

export const namesSomeone = (value: string): boolean => key(value) !== '';

/** Keep the file number, mapped cells, and unmapped columns (#1779). */
export function withImportedCells(question: Question, row: ImportRow): Question {
  const cells: Record<string, string> = {};
  const number = row.cells?.number;
  if (number?.trim()) {
    cells.number = number;
  } else if (question.importedCells?.number !== undefined) {
    cells.number = question.importedCells.number;
  }
  for (const field of ['priority', 'status', 'received', 'responded'] as const) {
    const raw = row.cells?.[field];
    const value = raw?.trim() ? raw : question.importedCells?.[field];
    if (value !== undefined) cells[field] = value;
  }
  if (!row.askedBy.trim()) {
    const sender = question.importedCells?.askedBy;
    if (sender !== undefined) cells.askedBy = sender;
  } else if (!namesSomeone(row.askedBy) && !namesMatch(row.askedBy, question.askedBy)) {
    cells.askedBy = row.askedBy;
  }
  question = withImportedColumns(question, row);
  if (Object.keys(cells).length) return { ...question, importedCells: cells };
  const { importedCells, ...rest } = question;
  return importedCells === undefined ? question : rest;
}

/** A row with unmapped cells replaces the whole previous array in file order (#1779). */
function withImportedColumns(question: Question, row: ImportRow): Question {
  return row.columns?.length ? { ...question, importedColumns: row.columns } : question;
}

function withoutRepeatedCells(question: Question) {
  const { updatedAt, importedCells, importedColumns, ...fields } = question;
  const repeated: Record<string, string> = {
    number: String(question.n),
    priority: question.priority,
    status: STATUS_LABEL[question.status],
    received: question.received,
    responded: question.responded,
  };
  const cells = Object.entries(importedCells ?? {}).filter(([cell, value]) => value !== repeated[cell]);
  const origin = responseOrigin(question);
  const columns = importedColumns?.filter(({ heading, value }) => heading !== 'Response origin' || value !== origin);
  return {
    ...fields,
    ...(cells.length ? { importedCells: Object.fromEntries(cells) } : {}),
    ...(columns?.length ? { importedColumns: columns } : {}),
  };
}

/** Repeated export cells alone leave the existing question untouched (#1779). */
export function sameQuestionExceptRepeatedCells(existing: Question, proposed: Question): boolean {
  return JSON.stringify(withoutRepeatedCells(existing)) === JSON.stringify(withoutRepeatedCells(proposed));
}

/** The imported cells and columns as one preview field (#1779). */
function describeCells(question: Question, quoted = false): string {
  const format = (heading: string, value: string) => quoted
    ? `${JSON.stringify(heading)}: ${JSON.stringify(value)}`
    : `${heading}: ${value}`;
  const mapped = Object.entries(question.importedCells ?? {}).map(([heading, value]) => format(heading, value));
  const unmapped = (question.importedColumns ?? []).map(({ heading, value }) => format(heading, value));
  return [...mapped, ...unmapped].join(' · ');
}

/** Quote ambiguous cell boundaries so a replacement is visible even when the plain text matches (#1779). */
export function describeCellChange(before: Question, after: Question): { from: string; to: string } | undefined {
  const from = describeCells(before);
  const to = describeCells(after);
  if (from !== to) return { from, to };
  const quotedFrom = describeCells(before, true);
  const quotedTo = describeCells(after, true);
  return quotedFrom !== quotedTo ? { from: quotedFrom, to: quotedTo } : undefined;
}
