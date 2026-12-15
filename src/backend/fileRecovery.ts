/**
 * A call that sends files can reach the model service after the service took one of them out of its store (the store
 * holds a limited number, and the one used longest ago goes first). The file is still in the deal's folders, so the
 * app uploads it again from where it came from and repeats the call once (#411). Nothing is deleted to make room.
 */
import { chained, copiedFields } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { requireRunningChecklist } from './checklistRunState';
import { issuedIds } from './issuedFiles';
import type { ModelService } from './service';
import type { StoreKeeper } from './storeKeeper';

/**
 * A call that sends files and is answered 404 may have lost one (North's reference documents a file lookup that answers
 * 404 for a missing file and names no code for a chat; a conversation North lacks is already marked `gone`). The keeper
 * checks the answer against the store's own listing, so a 404 for anything else changes nothing.
 */
export function isFileMissing(error: unknown): boolean {
  const { status, code } = (error ?? {}) as { status?: number; code?: unknown };
  return status === 404 && code !== 'gone';
}

/** a failure of the service (an outage, a refusal) names its status or code; a source that cannot be read does not */
const classifiedFields = (error: unknown): boolean => {
  const { status, code, retryable } = (error ?? {}) as Record<string, unknown>;
  // a code of the file system (ENOENT) names a source that could not be read, not a failure of the service
  const local = typeof error === 'object' && error !== null && 'syscall' in error;
  return !local && (status !== undefined || code !== undefined || retryable !== undefined);
};

/** the failure of the service that ends a restore: the error itself, or the first of several that names one */
function classifier(error: unknown): unknown {
  if (classifiedFields(error)) return error;
  if (!(error instanceof AggregateError)) return undefined;
  for (const member of error.errors) {
    const found = classifier(member);
    if (found) return found;
  }
  return undefined;
}

const KEPT_FIELDS = ['providerCode', 'retryable', 'retryAfterMs', 'text', 'upload'] as const;

/** The error that ends the call, its classification and fields kept, with the first refusal beside it. */
function alongside(what: string, first: unknown, last: unknown, classifiedBy: unknown = last): Error {
  const fields = (classifiedBy ?? {}) as Record<string, unknown>;
  const present = KEPT_FIELDS.filter((key) => fields[key] !== undefined);
  const kept = Object.fromEntries(present.map((key) => [key, fields[key]]));
  return Object.assign(new AggregateError([first], what, { cause: last }), copiedFields(classifiedBy), kept);
}

type Files = { files?: string[]; model: string };
const conversationOf = (input: object) => (input as { conversation?: string }).conversation;

/** The conversation can no longer be carried on, though the files are in the store again. */
const conversationLostAFile = (refusal: unknown, model: string): Error =>
  Object.assign(chained(`A file the conversation held was lost and uploaded again (model ${model})`, refusal),
    { code: 'gone', retryable: false });

/** A stopped checklist round ends the call; the refusal that led here is kept. */
function stopIfStopped(refusal: unknown, model: string): void {
  try {
    requireRunningChecklist();
  } catch (stop) {
    noted(refusal, `the refusal before a stopped round ended the recovery of a file (model ${model})`);
    throw stop;
  }
}

/**
 * Upload the files the service lost again; the ids to send now, or the error that ends the call. A turn of a kept
 * conversation that sends no files can still be refused for a file an earlier turn attached, so every file the job
 * was given is looked at, and one lost is attached to this turn again.
 */
async function filesPutBack(
  input: Files & { conversation?: string }, error: unknown, keeper: Pick<StoreKeeper, 'restore'>,
): Promise<{ files: string[]; earlierLost: boolean }> {
  const sent = input.files ?? [];
  const earlier = input.conversation ? issuedIds().filter((fileId) => !sent.includes(fileId)) : [];
  let restored: Map<string, string>;
  try {
    restored = await keeper.restore([...sent, ...earlier], input.model);
  } catch (restoreError) {
    // the restore error ends the call (an outage is an outage), the refusal that led to it stays beside it
    const classifiedBy = classifier(restoreError) ?? error;
    throw alongside('The file the service lost could not be uploaded again', error, restoreError, classifiedBy);
  }
  const again = earlier.flatMap((fileId) => restored.get(fileId) ?? []);
  const files = [...sent.map((fileId) => restored.get(fileId) ?? fileId), ...again];
  // nothing to put back (the lost file is not a document of the store): the service's own answer stands
  if (files.length === sent.length && files.every((fileId, i) => fileId === sent[i])) throw error;
  return { files: [...new Set(files)], earlierLost: again.length > 0 };
}

/** the repeat of a call after its files were put back; its failure is the call's own, with the first refusal kept */
async function repeated<I extends Files, R>(
  input: I, files: string[], refusal: unknown, run: (input: I) => Promise<R>,
): Promise<R> {
  try {
    const answer = await run({ ...input, files });
    noted(refusal, `a file the service lost was uploaded again (model ${input.model})`);
    return answer;
  } catch (second) {
    noted(refusal, `the refusal before a file was uploaded again (model ${input.model})`);
    // a conversation that holds a lost file is refused whatever this turn sends: it is finished
    if (conversationOf(input) && isFileMissing(second)) throw conversationLostAFile(second, input.model);
    throw second;
  }
}

export function withFileRecovery(service: ModelService, keeper: Pick<StoreKeeper, 'restore'>): ModelService {
  /** run the call; if the service lost a file it sends, put the files back and run it again, once */
  async function recovered<I extends Files, R>(input: I, run: (input: I) => Promise<R>): Promise<R> {
    try {
      return await run(input);
    } catch (error) {
      if (!isFileMissing(error) || (!input.files?.length && !conversationOf(input))) throw error;
      const { files, earlierLost } = await filesPutBack(input, error, keeper);
      stopIfStopped(error, input.model);
      // the conversation itself still holds a file that is gone, so it is refused whatever this turn sends: it is
      // finished and the caller carries on in a new one, as when the service no longer has it (agentTalk.ts)
      if (earlierLost) throw conversationLostAFile(error, input.model);
      return repeated(input, files, error, run);
    }
  }
  return new Proxy(service, {
    get(target, key) {
      if (key === 'complete') {
        return (input: Parameters<ModelService['complete']>[0], ...rest: unknown[]) =>
          recovered(input, (next) => (target.complete as (...a: unknown[]) => Promise<string>)(next, ...rest));
      }
      if (key === 'converse' && target.converse) {
        const talk = target.converse as (...a: unknown[]) => ReturnType<NonNullable<ModelService['converse']>>;
        return (input: Parameters<NonNullable<ModelService['converse']>>[0], ...rest: unknown[]) =>
          recovered(input, (next) => talk.call(target, next, ...rest));
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
