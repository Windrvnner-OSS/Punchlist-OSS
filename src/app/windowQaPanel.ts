import { z } from 'zod';
import { DealId } from '../domain/model';
import { ok } from '../domain/result';
import { actionParseFailure } from './action';
import type { CatalogRequest } from './dispatchCatalog';
import { addQaPanelQuestion } from './qaPanelWorkflow';
import type { Store } from './store';

const schema = z.strictObject({ dealId: DealId, workstream: z.string() });

export type WindowQaPanelRequest = { name: 'AddQaPanelQuestion'; input: z.infer<typeof schema> };
export type QaPanelOutcome = { kind: 'qaPanelAdded'; added: boolean };

export async function createWindowQaPanelQuestion(store: Store, input: unknown) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) return actionParseFailure(parsed.error);
  const { dealId, workstream } = parsed.data;
  return ok<QaPanelOutcome>({ kind: 'qaPanelAdded', added: await addQaPanelQuestion(store, dealId, workstream) });
}
