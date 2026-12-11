import { z } from 'zod';

export const SuggestedEntry = z.object({
  answer: z.string(),
  answerVersion: z.string().optional(),
  question: z.string(),
  text: z.string().optional(),
  proposed: z.literal(true).optional(),
  order: z.int().nonnegative().optional(),
  putAway: z.literal(true).optional(),
  verdict: z.object({ verdict: z.enum(['yes', 'partly', 'no']), why: z.string() }).optional(),
});

export type SuggestedEntry = z.infer<typeof SuggestedEntry>;

/** On disk each line supplies exactly one fact, and only a dismissal can omit the question text. */
export function decodeSuggested(raw: unknown): SuggestedEntry | null {
  const parsed = SuggestedEntry.safeParse(raw);
  if (!parsed.success) return null;
  const { proposed, putAway, verdict, text, order } = parsed.data;
  const facts = Number(!!proposed) + Number(!!putAway) + Number(!!verdict);
  if (Boolean(proposed) !== (order !== undefined)) return null;
  return facts === 1 && (text !== undefined || putAway) ? parsed.data : null;
}
