/**
 * A call that sends files can reach the model service after the service took one of them out of its store (the store
 * holds a limited number, and the one used longest ago goes first). The file is still in the deal's folders, so the
 * app uploads it again from where it came from and repeats the call once (#411). Nothing is deleted to make room.
 */
import { chained, copiedFields } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { isChecklistRefusal, requireRunningChecklist } from './checklistRunState';
import type { ModelService } from './service';
import type { StoreKeeper } from './storeKeeper';

/**
 * A call that sends files and is answered 404 may have lost one (North's reference documents a file lookup that answers
 * 404 for a missing file and names no code for a chat; a conversation North lacks is already marked `gone`). The keeper
 * checks the answer against the store's own listing, so a 404 for anything else changes nothing.
 */
export function isFileMissing(error: unknown): boolean {
  const { status, code, providerCode } = (error ?? {}) as { status?: number; code?: unknown; providerCode?: unknown };
  // the service's published example of a 404 for something else than a file is a missing agent
  return status === 404 && code !== 'gone' && providerCode !== 'AGENT_NOT_FOUND';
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

/** The conversation can no longer be carried on: a turn of it was refused 404 and no turn can put that right. */
const conversationLostAFile = (refusal: unknown, model: string): Error =>
  Object.assign(chained(`The service refused a conversation turn as not found (model ${model})`, refusal),
    { code: 'gone', retryable: false, lostAttachment: true });

export const isLostAttachment = (error: unknown): boolean =>
  (error as { lostAttachment?: boolean } | null)?.lostAttachment === true;

/** A stopped checklist round ends the call; the refusal that led here is kept. */
function stopIfStopped(refusal: unknown, model: string): void {
  try {
    requireRunningChecklist();
  } catch (stop) {
    noted(refusal, `the refusal before a stopped round ended the recovery of a file (model ${model})`);
    throw stop;
  }
}

/** Upload the files this call sends that the service lost; the ids to send now, or none when it sends no lost file. */
async function filesPutBack(
  input: Files, named: string, error: unknown, keeper: Pick<StoreKeeper, 'restore'>,
): Promise<string[] | undefined> {
  const sent = input.files ?? [];
  let restored: Map<string, string>;
  try {
    restored = await keeper.restore(sent, named);
  } catch (restoreError) {
    if (isChecklistRefusal(restoreError)) stopIfStopped(error, named);   // a stopped round is raised as it is
    throw failedRestore(error, restoreError);
  }
  const files = sent.map((fileId) => restored.get(fileId) ?? fileId);
  // nothing to put back: the lost file is not one of this call's, or not a document of the store
  return files.every((fileId, i) => fileId === sent[i]) ? undefined : files;
}

/** the restore error ends the call (an outage is an outage), the refusal that led to it stays beside it */
function failedRestore(refusal: unknown, restoreError: unknown): Error {
  const classifiedBy = classifier(restoreError) ?? refusal;
  return alongside('The file the service lost could not be uploaded again', refusal, restoreError, classifiedBy);
}

/**
 * A kept conversation is refused for a file the service lost, which no turn can put right: the conversation is
 * finished and the caller carries on in a new one (agentTalk.ts). Its files are put back when a call sends them.
 */
function endConversation(named: string, refusal: unknown): never {
  stopIfStopped(refusal, named);
  noted(refusal, `the refusal that ended a conversation (model ${named})`);
  throw conversationLostAFile(refusal, named);
}

/** the repeat of a call after its files were put back; its failure is the call's own, with the first refusal kept */
async function repeated<I extends Files, R>(
  input: I, named: string, files: string[], refusal: unknown, run: (input: I) => Promise<R>,
): Promise<R> {
  try {
    const answer = await run({ ...input, files });
    noted(refusal, `a file the service lost was uploaded again (model ${named})`);
    return answer;
  } catch (second) {
    noted(refusal, `the refusal before a file was uploaded again (model ${named})`);
    // a conversation that holds a lost file is refused whatever this turn sends: it is finished
    if (conversationOf(input) && isFileMissing(second)) return endConversation(named, second);
    throw second;
  }
}

/** what a refusal of a call that may have sent a lost file leads to: a repeat, the end of a conversation, or itself */
async function afterRefusal<I extends Files, R>(
  input: I, error: unknown, run: (input: I) => Promise<R>, keeper: Pick<StoreKeeper, 'restore'>, named: string,
): Promise<R> {
  if (!isFileMissing(error)) throw error;
  const files = input.files?.length ? await filesPutBack(input, named, error, keeper) : undefined;
  if (!files) {
    // the file lost may be one the conversation attached earlier, which no turn can put right
    if (conversationOf(input)) return endConversation(named, error);
    throw error;
  }
  stopIfStopped(error, named);
  return repeated(input, named, files, error, run);
}

export function withFileRecovery(service: ModelService, keeper: Pick<StoreKeeper, 'restore'>): ModelService {
  /** run the call; if the service lost a file it sends, put the files back and run it again, once */
  async function recovered<I extends Files, R>(input: I, run: (input: I) => Promise<R>): Promise<R> {
    try {
      return await run(input);
    } catch (error) {
      return afterRefusal(input, error, run, keeper, service.modelId?.(input.model) ?? input.model);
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
