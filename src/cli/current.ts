import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fail, invalid, notFound, ok, type Result } from '../domain/result';
import type { Page } from '../domain/page';
import type { DealLabel } from './output';
import { withStateLock } from './stateLock';

export interface DealRow { id: string; name: string }
export type NumberedDeal = DealRow & { number: number };
export type ReadDeals = (page: number) => Promise<Result<Page<DealRow>>>;

const STATE_FILE = 'cli.json';
const lockOf = (home: string) => path.join(home, `${STATE_FILE}.lock`);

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
  const known = deals.find((deal) => deal.id === arg || deal.name === arg);
  return ok({ id: arg, label: known ? { number: known.number, name: known.name, id: known.id } : null });
}

const damaged = () => fail(invalid(`${STATE_FILE} is damaged; run \`punchlist open <deal>\` to replace it`));

/** Cleanup after a failed save must not hide the failure by throwing itself (a home that is not a folder). */
function removeQuietly(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // the save already failed and is reported
  }
}

interface State { deal?: string; deals: string[] }

function readState(home: string): Result<State> {
  let text: string;
  try {
    text = readFileSync(path.join(home, STATE_FILE), 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? ok({ deals: [] }) : damaged();
  }
  try {
    const { deal, deals } = JSON.parse(text) as { deal?: unknown; deals?: unknown };
    const known = Array.isArray(deals) && deals.every((id) => typeof id === 'string');
    const chosen = deal === undefined || typeof deal === 'string';
    return chosen && known ? ok({ deal, deals } as State) : damaged();
  } catch {
    return damaged();
  }
}

/** The state is written whole and renamed into place, so a failed save leaves the earlier state (#1739). */
function writeState(home: string, state: State): Result<void> {
  const file = path.join(home, STATE_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
    renameSync(temporary, file);
    return ok(undefined);
  } catch (error) {
    removeQuietly(temporary);
    return fail(invalid(`${STATE_FILE} could not be saved: ${(error as Error).message}`));
  }
}

/** `open` replaces a damaged state file, as its error tells the person to do. */
export function healState(home: string): Result<void> {
  return withStateLock(lockOf(home), () => (readState(home).ok ? ok(undefined) : writeState(home, { deals: [] })));
}

/** The deal `open` chose, saved in the install's home so later commands in this program use it. */
export function saveOpenedDeal(home: string, id: string): Result<void> {
  return withStateLock(lockOf(home), () => {
    const state = readState(home);
    return writeState(home, { deals: state.ok ? state.value.deals : [], deal: id });
  });
}

/**
 * Decision (#1739): a deal's number is its place in the install's append-only record of deals seen. A new deal
 * takes the next number and a deleted deal's number stays unused, so a number never names another deal later.
 */
export function stableNumbers(home: string, listed: readonly NumberedDeal[]): Result<NumberedDeal[]> {
  return withStateLock(lockOf(home), () => numberDeals(home, listed));
}

function numberDeals(home: string, listed: readonly NumberedDeal[]): Result<NumberedDeal[]> {
  const state = readState(home);
  if (!state.ok) return state;
  const known = state.value.deals;
  const added = listed.filter((deal) => !known.includes(deal.id)).map((deal) => deal.id);
  if (added.length > 0) {
    const saved = writeState(home, { ...state.value, deals: [...known, ...added] });
    if (!saved.ok) return saved;
  }
  const order = [...known, ...added];
  const numbered = listed.map((deal) => ({ ...deal, number: order.indexOf(deal.id) + 1 }));
  return ok(numbered.sort((a, b) => a.number - b.number));
}

export function openedDeal(home: string): Result<string | undefined> {
  const state = readState(home);
  return state.ok ? ok(state.value.deal) : state;
}
