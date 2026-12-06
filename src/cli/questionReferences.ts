import { dealIdOf, scopeOfKey } from '../app/conversationScope';
import { isQuestionNumber } from '../app/actions/readQuestions';
import { fail, invalid, notFound, ok, rejected, type Result } from '../domain/result';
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

async function deletedId(dispatch: Dispatch, deal: string, number: string, copy: unknown): Promise<Result<string>> {
  const ids = new Set<string>();
  let hasKeptCopy = false;
  for (let page = 1, pages = 1; page <= pages; page += 1) {
    const result = await dispatch({ name: 'Deleted', input: { deal, page } });
    if (!result.ok) return result;
    if (result.value.kind !== 'action') return fail(invalid('The deleted question list was not returned'));
    const data = result.value.data as Page<{ kind: string; number?: string; id: string; copy?: string }>;
    pages = data.pages;
    for (const row of data.items) {
      if (row.kind !== 'question' || row.number !== number) continue;
      if (row.copy === copy) ids.add(row.id);
      if (row.copy !== undefined) hasKeptCopy = true;
    }
  }
  if (ids.size === 0 && copy === undefined && hasKeptCopy) {
    return fail(rejected(`Deleted question ${number} matches only kept copies. Specify --copy to restore one.`));
  }
  if (ids.size === 0) return fail(notFound('Deleted question not found', number));
  if (ids.size > 1) {
    return fail(rejected(`More than one deleted question is numbered ${number}: ${[...ids].join(', ')}`));
  }
  return ok([...ids][0]);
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
    return found;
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
