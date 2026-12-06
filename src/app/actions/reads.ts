/** What the read actions share: a deal by ID, its records loaded, and a page of rows (#1616). */
import { z } from 'zod';
import { control } from '../../control';
import type { Deal } from '../../domain/model';
import { type Page, pageOfList } from '../../domain/page';
import { fail, notFound, ok, type Result } from '../../domain/result';
import { blankDealReferenceMessage, nonblankDealReference } from '../dealReference';
import { DEAL_LOAD_FAILED } from '../dealLoadFailed';
import type { Store } from '../store';

// The hosted catalog describes this field to callers before adapting names to IDs.
export const dealField = z.string().regex(nonblankDealReference, blankDealReferenceMessage)
  .describe("A deal's id or its name");

export const pageField = z.number().int().min(1).optional().describe('The page to read, from 1');

/** Look up an ID after the catalog has resolved any caller-facing reference. */
export function resolveDeal(store: Store, dealId: string): Result<Deal> {
  const { deals } = store.get();
  return Object.hasOwn(deals, dealId) ? ok(deals[dealId]) : fail(notFound('Deal not found', dealId));
}

/** The deal a caller means, with its records loaded; a failed load is refused as the Store refuses it. */
export async function readDeal(store: Store, dealId: string): Promise<Result<Deal>> {
  const resolved = resolveDeal(store, dealId);
  if (!resolved.ok) return resolved;
  await store.loadDeal(dealId, { gaps: false });
  if (store.get().dealLoad[dealId] !== 'loaded') {
    return fail({ kind: 'unreachable', message: DEAL_LOAD_FAILED });
  }
  return resolved;
}

/** a page of `rows` (from 1), no limit on characters, as many as the app gives a search at a time */
export const paged = <T>(rows: T[], page: number | undefined): Page<T> =>
  pageOfList(rows, page ?? 1, control.limits.searchPage, Infinity, () => '');
