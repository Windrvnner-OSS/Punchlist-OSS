import { z } from 'zod';
import { DealId } from './model';

export const familyLinkId = (dealId: string, docId: string): string => `fl_${dealId}_${docId}`;

export const FamilyLink = z.object({
  id: z.string(),
  rev: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  dealId: DealId,
  docId: z.string(),
  mode: z.enum(['alone', 'auto', 'linked']),
  family: z.string().nullable(),
  current: z.boolean(),
});

export type FamilyLink = z.infer<typeof FamilyLink>;
