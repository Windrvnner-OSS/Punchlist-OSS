import { z } from 'zod';
import { fail, notFound, ok } from '../../domain/result';
import { dealMissing, defineAction } from '../action';
import { logOf, updateQaLog } from '../qaLog';

export const RetryQaLog = defineAction({
  name: 'RetryQaLog',
  description: 'Retry the linked Q&A log now. For example, log --retry.',
  confirms: false,
  input: z.object({ dealId: z.string().min(1).describe('The deal whose linked Q&A log should be retried') }),
  async run(store, { dealId }) {
    const missing = dealMissing(store, dealId);
    if (missing) return missing;
    if (!logOf(store, dealId)) return fail(notFound('This deal has no Q&A log yet'));
    return ok(await updateQaLog(store, dealId));
  },
});
