import type { z } from 'zod';

type Issue = z.core.$ZodIssue;

/**
 * The issues of a failed parse, with each failed union replaced by the issues of its closest branch (the one with
 * the fewest), so a caller reads which field was wrong, not a bare "Invalid input" (#1739).
 */
export function closestIssues(issues: readonly Issue[]): Issue[] {
  return issues.flatMap((issue) => {
    if (issue.code !== 'invalid_union' || issue.errors.length === 0) return [issue];
    const closest = issue.errors.reduce((best, branch) => (branch.length < best.length ? branch : best));
    return closestIssues(closest.map((inner) => ({ ...inner, path: [...issue.path, ...inner.path] })));
  });
}
