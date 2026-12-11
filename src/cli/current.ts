import path from 'node:path';
import { dealsMatchingReference } from '../app/dealReference';
import { readLocalDataFile, writeLocalDataFile } from '../backend/localDataFile';
import { nodeFolder } from '../backend/nodeFolder';
import { chained, isKind } from '../domain/errors';
import { fail, failedWith, notFound, ok, type Result } from '../domain/result';
import type { Page } from '../domain/page';
import { noted } from '../ports/errorNotes';
import type { DealLabel } from './output';
import { numberDeals } from './dealLedger';
import type { TextSink } from './terminal';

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

interface State extends Record<string, unknown> { deal?: string }

function decodeState(text: string | null): State {
  const raw: unknown = JSON.parse(text ?? '{}');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('The saved selection is not an object');
  const { deal } = raw as Record<string, unknown>;
  if (deal !== undefined && typeof deal !== 'string') throw new Error('The saved deal is not text');
  return raw as State;
}

const selectionWarning = (message: string) => noted(new Error(message), 'recovering the saved deal selection');

export const reportSelectionRecovery = (stderr: TextSink) => (message: string) =>
  stderr.write(`Recovering the saved deal selection: ${message}\n`);

/** The deal `open` chose, saved without dropping saved selection data (#1739). */
export function saveOpenedDeal(
  home: string, id: string,
  warn: (message: string) => void = selectionWarning,
): Result<void> {
  try {
    const folder = nodeFolder(home);
    const state = readLocalDataFile(folder, STATE_FILE, decodeState, warn);
    writeLocalDataFile(folder, STATE_FILE, JSON.stringify({ ...state, deal: id }));
    return ok(undefined);
  } catch (error) {
    const { message, cause } = chained(`${STATE_FILE} could not be saved`, error);
    return fail({ kind: 'failed', message, cause });
  }
}

export function saveCliSelection(home: string, id: string, stderr: TextSink): Result<void> {
  return saveOpenedDeal(home, id, reportSelectionRecovery(stderr));
}

/** A deal's number is stable across runs, even runs at the same moment (`dealLedger.ts`). */
export function stableNumbers(home: string, listed: readonly NumberedDeal[]): Result<NumberedDeal[]> {
  try {
    return numberDeals(nodeFolder(path.join(home, LEDGER_FOLDER)), listed);
  } catch (error) {
    return failedWith('deal numbers could not be saved', error);
  }
}

export function openedDeal(home: string, warn = selectionWarning): Result<string | undefined> {
  try {
    return ok(readLocalDataFile(nodeFolder(home), STATE_FILE, decodeState, warn).deal);
  } catch (error) {
    const fix = isKind(error, 'LOCAL_DATA_RECOVERY_PENDING')
      ? 'Restore the saved selection from its recovery copy, or pass --deal <number or name>.'
      : 'Pass --deal <number or name> to bypass the saved selection.';
    const file = path.resolve(home, STATE_FILE);
    const { message, cause } = chained(`${file} could not be read. ${fix}`, error);
    return fail({ kind: 'invalid', message, cause });
  }
}
