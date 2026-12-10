import { readFileSync } from 'node:fs';
import path from 'node:path';
import { dealsMatchingReference } from '../app/dealReference';
import { nodeFolder } from '../backend/nodeFolder';
import { failureDetails } from '../domain/failureDetails';
import { serviceWords, fail, invalid, notFound, ok, type Result } from '../domain/result';
import type { Page } from '../domain/page';
import type { DealLabel } from './output';
import { numberDeals } from './dealLedger';

export interface DealRow { id: string; name: string }
export type NumberedDeal = DealRow & { number: number };
type ReadDeals = (page: number) => Promise<Result<Page<DealRow>>>;

const STATE_FILE = 'cli.json';
const LEDGER_FOLDER = 'deal-numbers';

/** Every deal, in the host's order across all pages, numbered from 1 as `deals` prints them (#1739). */
export async function allDeals(read: ReadDeals): Promise<Result<NumberedDeal[]>> {
  const deals: NumberedDeal[] = [];
  for (let page = 1, pages = 1; page <= pages; page += 1) {
    const result = await read(page);
    if (!result.ok) return result;
    pages = result.value.pages;
    for (const row of result.value.items) deals.push({ number: deals.length + 1, ...row });
  }
  return ok(deals);
}

/**
 * A number is the deal that holds it in `deals`; anything else goes to the host as an id or an exact name, which its
 * resolver matches (decisions #1739). The label is known only when the list shows that deal.
 */
export function resolveDealArg(
  arg: string, deals: readonly NumberedDeal[],
): Result<{ id: string; label: DealLabel | null }> {
  if (/^\d+$/.test(arg)) {
    const deal = deals.find((candidate) => candidate.number === Number(arg));
    return deal
      ? ok({ id: deal.id, label: { number: deal.number, name: deal.name, id: deal.id } })
      : fail(notFound(`There is no deal number ${arg} now. Run \`punchlist deals\` to see the numbers.`));
  }
  const byId = deals.find((deal) => deal.id === arg);
  const names = byId ? [] : dealsMatchingReference(deals, arg);
  const known = byId ?? (names.length === 1 ? names[0] : undefined);
  return ok({ id: arg, label: known ? { number: known.number, name: known.name, id: known.id } : null });
}

const damaged = (error: unknown) => fail({
  ...failureDetails(error), kind: 'invalid',
  message: `${STATE_FILE} is damaged (${serviceWords(error)}); run \`punchlist open <deal>\` to replace it`,
});

interface State { deal?: string }

function readState(home: string): Result<State> {
  let text: string;
  try {
    text = readFileSync(path.join(home, STATE_FILE), 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? ok({}) : damaged(error);
  }
  try {
    const { deal } = JSON.parse(text) as { deal?: unknown };
    return deal === undefined || typeof deal === 'string' ? ok({ deal }) : damaged('the saved deal is not text');
  } catch (error) {
    return damaged(error);
  }
}

/**
 * The state is written whole beside the file and moved over it (the app's `nodeFolder` write), so a failed save
 * leaves the earlier state and the last of two saves wins whole (#1739).
 */
function writeState(home: string, state: State): Result<void> {
  try {
    nodeFolder(home).write(STATE_FILE, JSON.stringify(state));
    return ok(undefined);
  } catch (error) {
    return fail(invalid(`${STATE_FILE} could not be saved: ${(error as Error).message}`));
  }
}

/** The deal `open` chose, saved in the install's home so later commands in this program use it. */
export function saveOpenedDeal(home: string, id: string): Result<void> {
  return writeState(home, { deal: id });
}

/** A deal's number is stable across runs, even runs at the same moment (`dealLedger.ts`). */
export function stableNumbers(home: string, listed: readonly NumberedDeal[]): Result<NumberedDeal[]> {
  try {
    return numberDeals(nodeFolder(path.join(home, LEDGER_FOLDER)), listed);
  } catch (error) {
    return fail(invalid(`deal numbers could not be saved: ${(error as Error).message}`));
  }
}

export function openedDeal(home: string): Result<string | undefined> {
  const state = readState(home);
  return state.ok ? ok(state.value.deal) : state;
}
