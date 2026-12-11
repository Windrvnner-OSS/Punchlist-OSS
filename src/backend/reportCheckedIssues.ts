import { isObject } from './lenient';
import type { ReportRead } from './reportRead';
import type { Known } from './reportTypes';

export type CheckedIssue = Exclude<ReturnType<ReportRead['issueOf']>, { kind: 'untitled' }>;
// Validate report issue rows and retain their reply positions.
export function* checkedIssues(r: ReportRead, rows: unknown[], known: Known[]) {
  for (const [index, row] of rows.entries()) {
    if (!isObject(row)) yield { problem: `Issue ${index + 1}: Expected an issue object.` } as const;
    else {
      const issue = r.issueOf(row, known);
      if (issue.kind === 'untitled') {
        yield { problem: `Issue ${index + 1}: Missing title.`, untitled: row } as const;
      } else yield { row, issue, index } as const;
    }
  }
}
