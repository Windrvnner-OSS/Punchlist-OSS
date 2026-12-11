import { dealIdOf, scopeOfKey } from '../app/conversationScope';
import { isQuestionNumber } from '../app/actions/readQuestions';
import { fail, invalid, notFound, ok, rejected, type Failure, type Result } from '../domain/result';
import type { Page } from '../domain/page';
import type { CatalogClient } from './main';

type Lookup = (reference: unknown) => Promise<Result<unknown>>;
type Dispatch = CatalogClient['dispatch'];

async function readId(dispatch: Dispatch, deal: string, question: string): Promise<Result<string>> {
  const result = await dispatch({ name: 'GetQuestion', input: { deal, question } });
  if (!result.ok) return result;
  const row = result.value.kind === 'action' ? result.value.data as { id?: string } | null : null;
  return row?.id ? ok(row.id) : fail(invalid('The question read did not return an ID'));
}

interface QuestionMatch { id: string; copy?: string }
type DeletedRow = QuestionMatch & { kind: string; number?: string };

async function readDeletedPage(dispatch: Dispatch, deal: string, page: number): Promise<Result<Page<DeletedRow>>> {
  const result = await dispatch({ name: 'Deleted', input: { deal, page } });
  if (!result.ok) return result;
  const data = result.value.kind === 'action' ? result.value.data as Page<DeletedRow> | undefined : undefined;
  return Array.isArray(data?.items) ? ok(data) : fail(invalid('The deleted question list was not returned'));
}

function collectMatches(rows: DeletedRow[], number: string, matches: QuestionMatch[]) {
  for (const { kind, number: rowNumber, id, copy } of rows) {
    if (kind === 'question' && rowNumber === number) matches.push({ id, copy });
  }
}

function refuseRestore(error: Failure, copy: unknown, questionMatches: QuestionMatch[]): Result<never> {
  const detail = { copy, questionMatches };
  return fail({ ...error, ...detail });
}

/** Keep every matching row's identity separately from the IDs eligible for the requested restore (#2039). */
async function deletedId(dispatch: Dispatch, deal: string, number: string, copy: unknown): Promise<Result<string>> {
  const matches: QuestionMatch[] = [];
  for (let page = 1, pages = 1; page <= pages; page += 1) {
    const result = await readDeletedPage(dispatch, deal, page);
    if (!result.ok) return refuseRestore(result.error, copy, matches);
    collectMatches(result.value.items, number, matches);
    pages = result.value.pages;
  }
  return chooseRestoreId(number, copy, matches);
}

function chooseRestoreId(number: string, copy: unknown, matches: QuestionMatch[]): Result<string> {
  const ids = new Set(matches.filter((match) => match.copy === copy).map(({ id }) => id));
  if (ids.size === 1) return ok([...ids][0]);
  if (ids.size > 1) {
    const error = rejected(`More than one deleted question is numbered ${number}: ${[...ids].join(', ')}`);
    return refuseRestore(error, copy, matches);
  }
  if (copy === undefined && matches.some((match) => match.copy !== undefined)) {
    const error = rejected(`Deleted question ${number} matches only kept copies. Specify --copy to restore one.`);
    return refuseRestore(error, copy, matches);
  }
  return refuseRestore(notFound('Deleted question not found'), copy, matches);
}

async function resolveList(values: unknown[], lookup: Lookup): Promise<Result<unknown[]>> {
  const resolved = [];
  for (const value of values) {
    const result = await lookup(value);
    if (!result.ok) return result;
    resolved.push(result.value);
  }
  return ok(resolved);
}

function referenceDeal(input: Record<string, unknown>): unknown {
  const deal = input.dealId ?? input.deal;
  if (deal !== undefined || typeof input.conversation !== 'string') return deal;
  const scope = scopeOfKey(input.conversation);
  return scope ? dealIdOf(scope) : undefined;
}

/** Resolve only question reference slots, before any part of the write is dispatched (#1930). */
export async function resolveQuestionInput(
  dispatch: Dispatch, name: string, input: Record<string, unknown>,
): Promise<Result<Record<string, unknown>>> {
  const deal = referenceDeal(input);
  if (typeof deal !== 'string') return ok(input);
  const cache = new Map<string, Result<string>>();
  const lookup: Lookup = async (value) => {
    if (typeof value !== 'string' || !isQuestionNumber(value)) return ok(value);
    const found = cache.get(value) ?? await (name === 'RestoreQuestion'
      ? deletedId(dispatch, deal, value, input.copy)
      : readId(dispatch, deal, value));
    cache.set(value, found);
    const reference = { deal, questionNumber: Number(value) };
    return found.ok ? found : fail({ ...found.error, ...reference });
  };
  if ('questionId' in input) {
    const result = await lookup(input.questionId);
    return result.ok ? ok({ ...input, questionId: result.value }) : result;
  }
  if (name === 'SetQuestionsStatus' && Array.isArray(input.set)) {
    const set = await resolveList(input.set, async (row) => {
      if (typeof row !== 'object' || row === null || !('questionId' in row)) return ok(row);
      const result = await lookup(row.questionId);
      return result.ok ? ok({ ...row, questionId: result.value }) : result;
    });
    return set.ok ? ok({ ...input, set: set.value }) : set;
  }
  const list = name === 'MarkQuestionsSeen' ? 'questions' : 'questionIds';
  if (!Array.isArray(input[list])) return ok(input);
  const result = await resolveList(input[list], lookup);
  return result.ok ? ok({ ...input, [list]: result.value }) : result;
}
