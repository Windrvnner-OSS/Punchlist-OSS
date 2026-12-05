import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fail, invalid, notFound, ok, type Result } from '../domain/result';
import type { Page } from '../domain/page';
import type { DealLabel } from './output';

export interface DealRow { id: string; name: string }
export type NumberedDeal = DealRow & { number: number };
export type ReadDeals = (page: number) => Promise<Result<Page<DealRow>>>;

const STATE_FILE = 'cli.json';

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
 * A number is the deal at that place in `deals`; anything else goes to the host as an id or an exact name, which its
 * resolver matches (decisions #1739). The label is known only when the list shows that deal.
 */
export function resolveDealArg(
  arg: string, deals: readonly NumberedDeal[],
): Result<{ id: string; label: DealLabel | null }> {
  if (/^\d+$/.test(arg)) {
    const deal = deals[Number(arg) - 1];
    return deal
      ? ok({ id: deal.id, label: { number: deal.number, name: deal.name, id: deal.id } })
      : fail(notFound(`There is no deal number ${arg}. Run \`punchlist deals\` to see the numbers.`));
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

/**
 * The deal `open` chose, an id alone saved in the install's home so later commands in this program use it. The file
 * is written whole and renamed into place, so a failed save leaves the earlier choice (#1739).
 */
export function saveOpenedDeal(home: string, id: string): Result<void> {
  const file = path.join(home, STATE_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(temporary, JSON.stringify({ deal: id }), { mode: 0o600 });
    renameSync(temporary, file);
    return ok(undefined);
  } catch (error) {
    removeQuietly(temporary);
    return fail(invalid(`${STATE_FILE} could not be saved: ${(error as Error).message}`));
  }
}

export function openedDeal(home: string): Result<string | undefined> {
  let text: string;
  try {
    text = readFileSync(path.join(home, STATE_FILE), 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? ok(undefined) : damaged();
  }
  try {
    const { deal } = JSON.parse(text) as { deal?: unknown };
    return typeof deal === 'string' ? ok(deal) : damaged();
  } catch {
    return damaged();
  }
}
