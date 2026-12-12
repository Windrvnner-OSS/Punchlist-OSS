import { expected, isKind } from '../domain/errors';
import { maxOf } from '../domain/extrema';
import { failedAs, fail, failedWith, invalid, ok, type Result } from '../domain/result';
import type { NumberedDeal } from './current';

/** The part of the app's `nodeFolder` the ledger uses: list, read, and publish a whole file once under a name. */
export interface LedgerFolder {
  list(): string[];
  read(name: string): string | null;
  publishExclusive(name: string, text: string): void;
}

const NAME = /^ledger-(\d{8})\.json$/;
export const ledgerName = (generation: number) => `ledger-${String(generation).padStart(8, '0')}.json`;

interface Ledger { generation: number; ids: string[] }

const damaged = (name: string, reason?: unknown) => reason === undefined
  ? fail(invalid(`${name} is not a list of deals; removing the deal-numbers folder starts the numbers again from 1`))
  : failedAs('invalid', `${name} is not a list of deals; removing the deal-numbers folder starts the numbers again`
    + ' from 1', reason);

/** The newest published ledger: files are only ever added, so the highest generation is the current record. */
function latest(folder: LedgerFolder): Result<Ledger> {
  const generations = folder.list().flatMap((name) => (NAME.test(name) ? [Number(NAME.exec(name)?.[1])] : []));
  const generation = maxOf(generations, (found) => found, 0);
  if (generation === 0) return ok({ generation, ids: [] });
  const name = ledgerName(generation);
  const text = folder.read(name);
  let ids: unknown;
  try {
    ids = JSON.parse(text ?? 'null');
  } catch (error) {
    return damaged(name, error);
  }
  return Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? ok({ generation, ids }) : damaged(name);
}

/**
 * Decision (#1739): a deal's number is its place in the install's append-only record of deals seen. A new deal
 * takes the next number and a deleted deal's number stays unused, so a number never names another deal later.
 * Each change is a whole new file published under the next generation, which the file system refuses when another
 * run published it first. That run's deals are then read and this run's new deals go after them, so no run needs a
 * lock and none can overwrite another's numbers (same atomic write path as the app's records, `nodeFolder`).
 */
export function numberDeals(folder: LedgerFolder, listed: readonly NumberedDeal[]): Result<NumberedDeal[]> {
  for (;;) {
    let ledger: Result<Ledger>;
    try {
      ledger = latest(folder);
    } catch (error) {
      return failedWith('deal numbers could not be read', error);
    }
    if (!ledger.ok) return ledger;
    const order = ledger.value.ids;
    const numbers = new Map<string, number>();
    for (const [index, id] of order.entries()) {
      if (!numbers.has(id)) numbers.set(id, index + 1);
    }
    const added = listed.filter((deal) => !numbers.has(deal.id)).map((deal) => deal.id);
    for (const id of added) {
      order.push(id);
      if (!numbers.has(id)) numbers.set(id, order.length);
    }
    if (added.length > 0) {
      try {
        folder.publishExclusive(ledgerName(ledger.value.generation + 1), JSON.stringify(order));
      } catch (error) {
        if (isKind(error, 'EEXIST')) {
          expected(error, 'EEXIST');
          continue;
        }
        return failedWith('deal numbers could not be saved', error);
      }
    }
    const numbered = listed.map((deal) => ({ ...deal, number: numbers.get(deal.id)! }));
    return ok(numbered.sort((a, b) => a.number - b.number));
  }
}
