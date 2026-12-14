import { withCallRun } from '../backend/callTrace';
import { currentStopSignal } from '../backend/signInToken';
import { noted } from '../ports/errorNotes';
import { fail, failureText } from '../domain/result';
import type { Question } from '../domain/model';
import { recordFailure } from './failureLog';
import { settled } from './settled';
import { cutByStop, isStopCut } from '../backend/stopped';
import type { Unresolved } from './state';
import type { Store } from './store';
import type { UnresolvedLink } from './unresolvedLinks';

export type SearchProgress = { count: (remaining: number) => void };


/** Search in parallel, then allocate offers in point order, regardless of reply order (#1961). */
export async function searchUnresolved(
  store: Store, dealId: string, points: Unresolved[], pool: Question[], progress?: SearchProgress,
) {
  const byId = new Map(pool.map((q) => [q.id, q]));
  const questions = pool.map(({ id, text }) => ({ id, text }));
  const names: (string | null | undefined)[] = [];
  let remaining = points.length;
  progress?.count(remaining);
  await store.services.ai.jobs.map(points, async (point, index) => {
    const item = point.itemId ?? point.findingId ?? point.key;
    const search = () => searchedQuestion(store, dealId, point, questions, byId);
    names[index] = await withCallRun('askedAlready', search, item);
    progress?.count(--remaining);
  }, currentStopSignal(), 1).catch((error) => {
    if (!isStopCut(error)) throw error;
    noted(error, 'stopping unresolved search jobs');
  });
  const links: UnresolvedLink[] = [];
  const ask: Unresolved[] = [];
  const out: Unresolved[] = [];
  for (const [index, point] of points.entries()) {
    const id = names[index];
    const q = id ? byId.get(id) : undefined;
    if (id === undefined) out.push(point);
    else if (!q) ask.push(point);
    else {
      links.push({ point, q });
      byId.delete(q.id);
    }
  }
  return { links, ask, out };
}

async function searchedQuestion(
  store: Store, dealId: string, point: Unresolved, questions: readonly Pick<Question, 'id' | 'text'>[],
  byId: ReadonlyMap<string, Question>,
): Promise<string | null | undefined> {
  if (!questions.length) return null;
  const search = store.services.ai.askedAlready;
  const text = `${point.what} ${point.need}`.trim();
  const result = search
    ? await settled(() => search({ dealId, point: text, questions }))
    : fail({ kind: 'failed', message: 'Questions can’t be searched here' });
  if (result.ok && (result.value === null || byId.has(result.value))) return result.value;
  // #2009: a search a stop cut is not a provider failure, and its point goes back out to be tried again; a provider
  // failure that lands as the stop fires is logged, and its point goes out too
  if (cutByStop(result)) return;
  const cause = result.ok ? 'The search named a question outside the eligible pool'
    : failureText(result.error);
  const id = point.itemId ?? point.findingId ?? point.key;
  recordFailure(store.services.failures, { at: store.services.clock.now(), what: 'asked', id, cause });
}
