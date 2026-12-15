import { z } from 'zod';

/**
 * A long chat's older messages as the model's summary, kept with the answer that made it (Open WebUI keeps its own as
 * a checkpoint on a message). `upTo` is the id of the first message after it, which is sent as written.
 */
export const chatSummarySchema = z.object({
  text: z.string().min(1).describe('The summary of the messages before the checkpoint'),
  upTo: z.string().min(1).describe('The id of the first message the summary does not cover'),
});

export type ChatSummary = z.infer<typeof chatSummarySchema>;
