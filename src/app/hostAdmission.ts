import { signedOut, type Failure, type Result } from '../domain/result';

/** #1739: Trusted host work after canonical validation and before the command targets are read. */
export type BeforePlanning<I> = (input: I) => Promise<Result<void>>;

// Indexing progress and the Q&A log's file and exports are recorded even while read-only.
const SIGNED_OUT_OK = new Set([
  'RecordIndexingProgress', 'RecordQaLogExport', 'KeepQaLog', 'MoveQaLogFile', 'MoveQaLogFolder', 'SetQaLogFolder',
]);

/** whether a command needs the sign-in to run: trusted host work and local record keeping do not */
export function needsSignInToRun(name: string, system?: boolean) {
  return !system && !SIGNED_OUT_OK.has(name);
}

/** #1739: Catalog admission and Store execution use the same read-only guard. */
export function admissionFailure(readOnly: string | null, name: string, system?: boolean): Failure | undefined {
  if (readOnly && needsSignInToRun(name, system)) {
    return signedOut(readOnly);
  }
}

// #1739: Loading a cold deal can yield to the sign-in watcher before a command is ready to plan.
export async function prepareHostedCommand<I>(
  input: I, prepare: BeforePlanning<I>, admission: () => Result<never> | undefined,
): Promise<Result<never> | undefined> {
  const ready = await prepare(input);
  return admission() ?? (ready.ok ? undefined : ready);
}
