import { noted } from '../ports/errorNotes';
import type { RecordKind } from '../domain/model';

/** A stored record that could not be read is skipped and noted with its kind, id and revision (#2039). */
export function noteQuarantined(kind: RecordKind, id: string, rev: number, error: unknown): void {
  noted(error, `quarantining a stored ${kind} record ${id} (revision ${rev})`);
}
