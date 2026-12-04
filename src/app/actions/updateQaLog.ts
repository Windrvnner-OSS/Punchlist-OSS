/** Bring the deal's Q&A log file up to date with the app, as data (#1628). */
import { z } from 'zod';
import { defineAction } from '../action';
import { ok } from '../../domain/result';
import { loadedDeal } from './loadedDeal';
import { updateQaLog, type QaLogUpdateOutcome } from '../qaLog';

/** The outcome without `retry`, a function: a busy file is retried in the background and a later call takes over. */
export type UpdateQaLogData = QaLogUpdateOutcome extends infer Outcome
  ? Outcome extends unknown ? Omit<Outcome, 'retry'> : never : never;

export function withoutRetry(outcome: QaLogUpdateOutcome): UpdateQaLogData {
  if (!('retry' in outcome)) return outcome;
  const { retry: _retry, ...data } = outcome;
  return data;
}

export const UpdateQaLog = defineAction({
  name: 'UpdateQaLog',
  description:
    'Bring a deal\'s Q&A log file up to date with the app: the saved path, and what was added or changed. '
    + 'A busy file is retried in the background. Canceled also means a kept edit needs a person to place it, '
    + 'which only the window offers',
  confirms: false,
  input: z.object({ dealId: z.string().min(1).describe('The deal whose Q&A log is updated') }),
  async run(store, input) {
    const loaded = await loadedDeal(store, input.dealId);
    if (!loaded.ok) return loaded;
    return ok(withoutRetry(await updateQaLog(store, input.dealId)));
  },
});
