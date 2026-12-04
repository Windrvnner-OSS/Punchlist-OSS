import type { Result } from '../domain/result';

// #1739: The acceptance uses only editor text that the first write successfully saved.
export async function saveThenAcceptDraft<S, A, F = Extract<Result<never>, { ok: false }>>(
  steps: { save?: () => Promise<Result<S>>; accept(saved: S | undefined): Promise<Result<A>> },
  saveFailure?: (failure: Extract<Result<never>, { ok: false }>) => F,
): Promise<Result<A> | F> {
  if (!steps.save) return steps.accept(undefined);
  const saved = await steps.save();
  if (!saved.ok) return saveFailure ? saveFailure(saved) : saved;
  return steps.accept(saved.value);
}
