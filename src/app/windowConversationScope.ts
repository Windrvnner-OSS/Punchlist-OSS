import { z } from 'zod';

const id = z.string().min(1);
export const scopeInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('all'), conv: id.optional() }),
  z.strictObject({ kind: z.literal('deal'), dealId: id, conv: id.optional() }),
  z.strictObject({ kind: z.literal('finding'), dealId: id, findingId: id }),
  z.strictObject({ kind: z.literal('question'), dealId: id, questionId: id }),
]);
