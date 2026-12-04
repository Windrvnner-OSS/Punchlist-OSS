import { key } from './checklist';
import type { ImportRow } from './importExport';
import type { Question } from './model';

export const namesSomeone = (value: string): boolean => key(value) !== '';

/** Keep mapped cells that the question's own fields do not hold (#1779). */
export function withImportedCells(question: Question, row: ImportRow): Question {
  const cells: Record<string, string> = {};
  const number = row.cells?.number;
  if (number?.trim()) {
    if (number !== String(question.n)) cells.number = number;
  } else if (question.importedCells?.number !== undefined) {
    cells.number = question.importedCells.number;
  }
  for (const field of ['priority', 'status', 'received', 'responded'] as const) {
    if (row[field]) continue;
    const raw = row.cells?.[field];
    const value = raw?.trim() ? raw : question.importedCells?.[field];
    if (value !== undefined) cells[field] = value;
  }
  if (!namesSomeone(row.askedBy)) {
    // a new question already holds the cell as its sender; only a matched one keeps the sender it had
    const given = row.askedBy.trim() && row.askedBy !== question.askedBy ? row.askedBy : undefined;
    const sender = given ?? question.importedCells?.askedBy;
    if (sender !== undefined) cells.askedBy = sender;
  }
  if (Object.keys(cells).length) return { ...question, importedCells: cells };
  const { importedCells, ...rest } = question;
  return importedCells === undefined ? question : rest;
}

/** A question's imported cells for a preview line: "number: Q12 · priority: Urgent", in a fixed order (#1779). */
export function describeCells(cells: Question['importedCells']): string {
  return Object.entries(cells ?? {}).map(([field, value]) => `${field}: ${value}`).join(' · ');
}
