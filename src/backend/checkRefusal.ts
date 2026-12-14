/**
 * Why a person's check cannot start on a deal as it stands (see `checkOnce` in ai.ts), or nothing when it can. What
 * it needs from the AI backend comes in as a `CheckRefusalPort`.
 */
import { docsHash, type RoundKind, type RoundState } from './rounds';

/** the part of a deal's check context a refusal reads */
interface RefusalContext<I> {
  recs: unknown[];
  list: I[];
  findings: unknown[];
  /** the findings a person has closed: a check reassesses them against new documents (#52) */
  closed: unknown[];
  /** the ids of the documents on the deal now */
  here: string[];
  /** whether a person now owns the finding raised on a checklist item, so a check leaves the item alone */
  owned(it: I): boolean;
}

/** What a refusal needs from the AI backend. `X`: the deal's check context. */
export interface CheckRefusalPort<X> {
  /** what the deal's last check left out, or null when there was none */
  leftOut(dealId: string, x: X): Promise<{ round: RoundState; items: unknown[]; findings: unknown[] } | null>;
  /** why chosen items cannot be checked again, or nothing when they can */
  unchosen(x: X, chosen: string[]): string | undefined;
  /** the refusal when a check of this kind has no piece to run */
  nothingToCheck(kind: RoundKind): string;
}

/** Why a check cannot start on this deal as it stands, or nothing when it can. */
export async function refusedCheck<I, X extends RefusalContext<I>>(
  port: CheckRefusalPort<X>, dealId: string, kind: RoundKind, x: X, chosen?: string[],
): Promise<string | undefined> {
  if (!x.recs.length) return 'No documents have been indexed for this deal yet';
  const nothing = !x.list.filter((it) => !x.owned(it)).length && !x.findings.length && !x.closed.length;
  if (kind !== 'items' && nothing) return port.nothingToCheck(kind);
  if (kind === 'items') return port.unchosen(x, chosen ?? []);
  return kind === 'rest' ? restRefusal(port, dealId, x) : undefined;
}

/** Why "the rest" cannot be checked: the last check left nothing out, or the documents changed since. */
async function restRefusal<I, X extends RefusalContext<I>>(
  port: CheckRefusalPort<X>, dealId: string, x: X,
): Promise<string | undefined> {
  const lo = await port.leftOut(dealId, x);
  if (!lo || (!lo.items.length && !lo.findings.length)) return 'The last check left nothing out';
  if (lo.round.def.docs !== docsHash(x.here)) {
    return 'The documents have changed since the last check. Press Check again to check everything';
  }
  return undefined;
}
