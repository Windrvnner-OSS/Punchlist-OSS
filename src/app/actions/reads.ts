/** What the read actions share: a deal by ID, its records loaded, and a page of rows (#1616). */
import { z } from 'zod';
import { control } from '../../control';
import type { Deal } from '../../domain/model';
import type { Page } from '../../domain/page';
import { fail, notFound, ok, type Result } from '../../domain/result';
import { blankDealReferenceMessage, nonblankDealReference } from '../dealReference';
import { DEAL_LOAD_FAILED } from '../dealLoadFailed';
import type { Store } from '../store';

export const dealField = z.string().regex(nonblankDealReference, blankDealReferenceMessage)
  .describe('Deal ID (the catalog accepts and resolves names)');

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

/** A page of rows (from 1), with no character limit and the configured search size by default. */
export function paged<T>(rows: T[], page = 1, size = control.limits.searchPage): Page<T> {
  const offset = (page - 1) * size;
  return { items: rows.slice(offset, offset + size), page, pages: Math.ceil(rows.length / size), total: rows.length };
}
