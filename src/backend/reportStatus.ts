// What Overview shows of advisor-report reads, and the window's notice that a sweep ended (#1212).
import type { DocRecord } from './documents';
import { stateOf, incompleteReports, type ReportLine } from './reports';

/** the reports whose read stayed incomplete after every try; `candidates` lists the reports the sweep reads */
export function reportReadStatus(
  lines: { report?: ReportLine }[], records: DocRecord[], candidates: () => DocRecord[],
) {
  const state = stateOf(lines.flatMap((line) => (line.report ? [line.report] : [])));
  // most deals have none: the folders are only worked through for a deal that has a report out of tries
  if (!incompleteReports(records, state).length) {
    return {};
  }
  const incomplete = incompleteReports(candidates(), state);
  return incomplete.length ? { incompleteReports: incomplete } : {};
}

/**
 * Runs a reports sweep. When it ends, the window reads the deal's progress again: a read that used its last try may
 * have raised nothing, so no finding says so, and Overview lists it.
 */
export async function announcing(sweep: () => Promise<void>, announce: (() => void) | undefined) {
  try {
    await sweep();
  } finally {
    announce?.();
  }
}
