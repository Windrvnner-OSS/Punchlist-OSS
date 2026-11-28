import type { Mapping } from './importExport';
import { matchRows } from './logWrite';
import type { MatchQuestion } from './qaMatch';
import { fail, ok, rejected, type Result } from './result';

type LogHeader = { label: string; column: number };
export type QaLogLayout = { headers: LogHeader[]; mapping: Record<string, number | null> };
export type QaLogAnswers = {
  questions: MatchQuestion[];
  sent: Record<string, { response?: string; askedBy?: string }>;
};
type Columns = { columns: string[]; cols?: number[] };
type LogTable = Columns & { rows: string[][] };

export function logHeaders({ columns, cols }: Columns): LogHeader[] {
  return columns.map((label, index) => ({ label, column: cols?.[index] ?? index }));
}

export function logLayoutChanged() {
  return rejected('Remap in Import Q&A Log.');
}

export function hasUnnamedResponse({ headers, mapping }: QaLogLayout): boolean {
  return mapping.response != null && headers[mapping.response]?.label.trim() === '';
}

function sameHeadings(previous: LogHeader[], current: LogHeader[]): boolean {
  const oldLabels = previous.filter(({ label }) => label.trim());
  const newLabels = current.filter(({ label }) => label.trim());
  return oldLabels.length === newLabels.length && oldLabels.every(({ label, column }, index) =>
    newLabels[index].label === label && newLabels[index].column === column);
}

function uniqueColumn(headers: LogHeader[], label: string): number {
  const matches = headers.flatMap((header, index) => header.label === label ? [index] : []);
  return matches.length === 1 ? matches[0] : -1;
}

function selectedColumn(before: LogHeader, previous: LogHeader[], current: LogHeader[], unchanged: boolean) {
  const { label, column } = before;
  if (!label.trim()) return -1;
  if (unchanged) return current.findIndex((header) => header.column === column && header.label === label);
  if (uniqueColumn(previous, label) < 0) return -1;
  return uniqueColumn(current, label);
}

/** Surviving exact previous answers on the same question rows must identify one unnamed column (#282). */
function responseColumn(read: LogTable, mapping: Mapping, { questions, sent }: QaLogAnswers): number {
  const previous = new Map(Object.entries(sent));
  let candidates: number[] | undefined;
  for (const [id, row] of matchRows(read, mapping, questions, previous)) {
    const answer = previous.get(id)?.response;
    if (answer === undefined || answer === '') continue;
    const matches = read.rows[row].flatMap((value, column) => value === answer ? [column] : []);
    if (!matches.length) continue;
    candidates = candidates ? candidates.filter((column) => matches.includes(column)) : matches;
    if (!candidates.length) return -1;
  }
  if (candidates?.length !== 1 || read.columns[candidates[0]]?.trim() !== '') return -1;
  return candidates[0];
}

/** Match the person's choices to this read's compact column indexes before using any rows or planning edits (#282). */
export function resolveLogMapping(layout: QaLogLayout, read: LogTable, answers?: QaLogAnswers): Result<Mapping> {
  const current = logHeaders(read);
  const same = sameHeadings(layout.headers, current);
  const mapping = { ...layout.mapping } as Mapping;
  const unnamed = hasUnnamedResponse(layout);
  for (const field of Object.keys(mapping) as (keyof Mapping)[]) {
    const index = mapping[field];
    if (index == null || (field === 'response' && unnamed)) continue;
    const before = layout.headers[index];
    if (!before) return fail(logLayoutChanged());
    const position = selectedColumn(before, layout.headers, current, same);
    if (position < 0) return fail(logLayoutChanged());
    mapping[field] = position;
  }
  if (unnamed) {
    const column = answers ? responseColumn(read, mapping, answers) : -1;
    if (column < 0) return fail(logLayoutChanged());
    mapping.response = column;
  }
  return ok(mapping);
}

export function keptLogColumns(mapping: Record<string, number | null>) {
  const { text, n, askedBy } = mapping;
  return text == null ? undefined : {
    text, ...(n == null ? {} : { n }), ...(askedBy == null ? {} : { by: askedBy }),
  };
}
