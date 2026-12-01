/** What the read actions share: a deal by id or name, its records loaded, and a page of rows (#1616). */
import { z } from 'zod';
import { control } from '../../control';
import type { Deal } from '../../domain/model';
import { type Page, pageOfList } from '../../domain/page';
import { fail, notFound, rejected, type Result } from '../../domain/result';
import { myDeals } from '../dealUi';
import { dealNameKey } from '../state';
import type { Store } from '../store';

export const dealField = z.string().min(1).describe("A deal's id or its name");

export const pageField = z.number().int().min(1).optional().describe('The page to read, from 1');

/** a deal as a person tells two of one name apart: its name, its counterparty and its id */
const dealLine = (deal: Deal) => `${deal.name} (${deal.counterparty}) [${deal.id}]`;

/**
 * The deal a caller means: an id first, else the one deal on the person's list with that name (the app's own "same
 * name" rule). Several of one name are refused and listed, never guessed between.
 */
export function resolveDeal(store: Store, deal: string): Result<Deal> {
  const state = store.get();
  const byId = state.deals[deal];
  if (byId) return { ok: true, value: byId };
  const matches = myDeals(state).filter((candidate) => dealNameKey(candidate.name) === dealNameKey(deal));
  if (matches.length === 0) return fail(notFound('Deal not found', deal));
  if (matches.length > 1) {
    return fail(rejected(`More than one deal is named ${deal}: ${matches.map(dealLine).join('; ')}`));
  }
  return { ok: true, value: matches[0] };
}

/** The deal a caller means, with its records loaded; a failed load has no text, so one sentence says it. */
export async function readDeal(store: Store, deal: string): Promise<Result<Deal>> {
  const resolved = resolveDeal(store, deal);
  if (!resolved.ok) return resolved;
  await store.loadDeal(resolved.value.id, { gaps: false });
  if (store.get().dealLoad[resolved.value.id] !== 'loaded') {
    return fail({ kind: 'failed', message: 'The deal could not be read' });
  }
  return resolved;
}

/** a page of `rows` (from 1), as many as the app gives a search at a time */
export const paged = <T>(rows: T[], page: number | undefined, line: (row: T) => string): Page<T> =>
  pageOfList(rows, page ?? 1, control.limits.searchPage, Infinity, line);
