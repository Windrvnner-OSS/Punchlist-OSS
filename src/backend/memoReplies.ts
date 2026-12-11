/** Memo reply shapes. JSON form and repairs belong to lenient.ts. */
import { z } from 'zod';
import { RATINGS, type Rating } from '../domain/memo';
import { RISK_TITLE_FIELD, invalidTextMember, isObject, list, prose, textMemberProblem, word } from './lenient';

const ratingValue = z.string().transform((value, context): Rating => {
  const rating = RATINGS.find((candidate) => word(candidate) === word(value));
  if (rating) return rating;
  context.addIssue({ code: 'custom', message: `Expected one of ${RATINGS.join(', ')}` });
  return z.NEVER;
});
const ratingRow = z.object({ id: z.string(), rating: ratingValue });
const textList = z.unknown().transform((value, context) => {
  const invalid = invalidTextMember(value);
  if (!invalid) return prose(list(value) as string[]);
  context.addIssue({ code: 'custom', message: textMemberProblem(invalid) });
  return z.NEVER;
});
const riskRow = z.object({
  [RISK_TITLE_FIELD]: textList.transform((texts) => texts[0] ?? ''),
  findings: z.unknown().transform(list).pipe(z.array(z.unknown()).min(1)),
});
const paragraphs = textList.pipe(z.array(z.string()).min(1));
const writeUpReply = z.object({ paragraphs, sources: z.unknown() });
const summaryReply = z.object({ paragraphs });

interface RejectedRow {
  index: number | null;
  issues: string;
  raw: unknown;
}

function rejection(position: string, index: number | null, raw: unknown, error: z.ZodError): RejectedRow {
  const issues = error.issues.map(({ path, message }) => `${[position, ...path].join('.')}: ${message}`).join('\n');
  return { index, issues, raw };
}

type RowReader<Row> = (raw: unknown, index: number, rejected: RejectedRow[]) => Row | undefined;

function parseRows<Row>(root: string, value: unknown, read: RowReader<Row>) {
  const kept: Row[] = [];
  const rejected: RejectedRow[] = [];
  const array = z.array(z.unknown()).safeParse(value);
  if (!array.success) return { kept, rejected: [rejection(root, null, value, array.error)] };
  for (const [index, raw] of array.data.entries()) {
    const row = read(raw, index, rejected);
    if (row !== undefined) kept.push(row);
  }
  return { kept, rejected };
}

/** Keep the schema error on the row or member that failed, without discarding valid siblings. */
function checkedRow<Row>(
  root: string, schema: z.ZodType<Row>, raw: unknown, index: number, rejected: RejectedRow[], member?: number,
): Row | undefined {
  const row = schema.safeParse(raw);
  if (row.success) return row.data;
  const path = `${root}[${index}]`;
  rejected.push(rejection(member === undefined ? path : `${path}.findings[${member}]`, index, raw, row.error));
}

/** IDs are checked even when the rest of a row is malformed (#1162). */
export const ratingIds = (value: unknown) => list(value).filter(isObject)
  .map((row) => row.id).filter((id): id is string => typeof id === 'string');
export const groupingIds = (value: unknown) => list(value).filter(isObject)
  .flatMap((row) => list(row.findings)).filter((id): id is string => typeof id === 'string' && id.length > 0);

export function memoRatings(value: unknown, shown: Set<string>) {
  const seen = new Set<string>();
  const unique = ratingRow.superRefine(({ id }, context) => {
    if (!seen.has(id)) {
      seen.add(id);
      return;
    }
    context.addIssue({ code: 'custom', path: ['id'], message: 'Duplicate finding id' });
  });
  const rows = parseRows('ratings', value, (raw, index, rejected) =>
    checkedRow('ratings', unique, raw, index, rejected));
  return { ...rows, unshown: ratingIds(value).filter((id) => !shown.has(id)) };
}

const groupMember = z.string().min(1);

export function memoGrouping(value: unknown) {
  return parseRows('risks', value, (raw, index, rejected) => {
    const row = checkedRow('risks', riskRow, raw, index, rejected);
    if (!row) return;
    const findings = row.findings.map((member, memberIndex) =>
      checkedRow('risks', groupMember, member, index, rejected, memberIndex))
      .filter((member) => member !== undefined);
    if (findings.length) return { title: row.title, findings };
  });
}

export const memoWriteUp = (value: unknown) => {
  const parsed = writeUpReply.safeParse(value);
  return parsed.success ? parsed.data : null;
};

export const memoSummary = (value: unknown) => {
  const parsed = summaryReply.safeParse(value);
  return parsed.success ? parsed.data.paragraphs : [];
};

export const rejectedMemoRows = (rejected: RejectedRow[]) =>
  rejected.map(({ issues, raw }) => `${issues}\nRow as received: ${JSON.stringify(raw) ?? 'missing'}`).join('\n');
