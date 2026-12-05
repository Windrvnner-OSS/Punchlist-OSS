import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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

/** The deal `open` chose, an id alone saved in the install's home so later commands in this program use it. */
export function saveOpenedDeal(home: string, id: string): void {
  const file = path.join(home, STATE_FILE);
  mkdirSync(home, { recursive: true });
  writeFileSync(file, JSON.stringify({ deal: id }), { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function openedDeal(home: string): Result<string | undefined> {
  let text: string;
  try {
    text = readFileSync(path.join(home, STATE_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ok(undefined);
    return fail(invalid(`${STATE_FILE} could not be read; delete it and run \`punchlist open <deal>\``));
  }
  try {
    const { deal } = JSON.parse(text) as { deal?: unknown };
    return ok(typeof deal === 'string' ? deal : undefined);
  } catch {
    return fail(invalid(`${STATE_FILE} is damaged; delete it and run \`punchlist open <deal>\``));
  }
}

/** `open` takes only a deal the list shows: by number, id or exact name; two deals of one name are refused (#1739). */
export function openTarget(arg: string, deals: readonly NumberedDeal[]): Result<NumberedDeal> {
  const byNumber = /^\d+$/.test(arg) ? deals[Number(arg) - 1] : undefined;
  const matches = byNumber ? [byNumber] : deals.filter((deal) => deal.id === arg || deal.name === arg);
  if (matches.length === 1) return ok(matches[0]);
  if (matches.length === 0) {
    return fail(notFound(`No deal is named or numbered "${arg}". Run \`punchlist deals\` to see them.`));
  }
  return fail({
    kind: 'rejected', reason: 'ambiguous',
    message: `More than one deal is named "${arg}". Open one by its number from \`punchlist deals\`.`,
    matches: matches.map(({ id, name }) => ({ id, name })),
  });
}
