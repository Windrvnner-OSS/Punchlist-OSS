import { z } from 'zod';
import { ok } from '../../domain/result';
import { defineAction } from '../action';
import { settled } from '../settled';

export const Calls = defineAction({
  name: 'Calls',
  description: 'Read this PC’s model call log',
  confirms: false,
  input: z.object({
    run: z.string().optional().describe('Only calls from this run ID'),
    step: z.string().optional().describe('Only calls from this step'),
    item: z.string().optional().describe('Only calls from this item ID'),
  }),
  async run(store, { run, step, item }) {
    return settled(async () => ok({ entries: await store.services.ai.callLog({ runId: run, step, item }) }));
  },
});
