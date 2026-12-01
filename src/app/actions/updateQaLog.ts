/** Bring the deal's Q&A log file up to date with the app, as data (#1628). */
import { z } from 'zod';
import { dealMissing, defineAction } from '../action';
import { ok } from '../../domain/result';
import { updateQaLog, type QaLogUpdateOutcome } from '../qaLog';

/** The outcome without `retry`, a function: a caller outside the window reads data and starts the next update itself. */
export type UpdateQaLogData = QaLogUpdateOutcome extends infer Outcome
  ? Outcome extends unknown ? Omit<Outcome, 'retry'> : never : never;

function withoutRetry(outcome: QaLogUpdateOutcome): UpdateQaLogData {
  const { retry: _retry, ...data } = outcome as QaLogUpdateOutcome & { retry?: unknown };
  return data;
}

export const UpdateQaLog = defineAction({
  name: 'UpdateQaLog',
  description: 'Bring a deal\'s Q&A log file up to date with the app: how it ended, and what was added or changed',
  confirms: false,
  input: z.object({ dealId: z.string().min(1).describe('The deal whose Q&A log is updated') }),
  async run(store, input) {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    return ok(withoutRetry(await updateQaLog(store, input.dealId)));
  },
});
