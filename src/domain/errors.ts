/**
 * The only ways code handles a caught error (Decision: No error is thrown away). An error is wrapped with `chained`,
 * which keeps it as the cause. It is ignored only with `expected`, for the one kind of error the code expects, or with
 * `noted` (src/ports/errorNotes.ts), which records it. `scripts/grit/keep-the-error.grit` fails the build otherwise.
 */
/** the fields of a thrown value that callers key on, kept on an error that wraps it */
export const copiedFields = (error: unknown) => {
  const { code, status, model, stopCut } = (error ?? {}) as {
    code?: string; status?: number; model?: string; stopCut?: true;
  };
  return {
    ...(code !== undefined ? { code } : {}),
    ...(stopCut !== undefined ? { stopCut } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(model !== undefined ? { model } : {}),
  };
};

/** an error with the fields callers key on, which are copied from the error it wraps */
export type ChainedError = Error & { code?: string; status?: number; model?: string; stopCut?: true };

/**
 * An error that says what was being done and keeps the caught error as its cause. `what` never repeats the cause's
 * words: the chain prints them (`errorChainText`).
 */
export const chained = (what: string, cause: unknown): ChainedError =>
  Object.assign(new Error(what, { cause }), copiedFields(cause));

/**
 * Returns when `error` is the kind the caller expects: its `code` is one of `kinds`, or it is an instance of a class in
 * `kinds` (for example a missing file, or a tolerated bad JSON text). Any other error is thrown again unchanged.
 */
export function expected(error: unknown, ...kinds: Array<string | (new (...args: never[]) => Error)>): void {
  const code = (error as { code?: unknown } | null)?.code;
  const fits = kinds.some((kind) => (typeof kind === 'string' ? code === kind : error instanceof kind));
  if (!fits) throw error;
}
