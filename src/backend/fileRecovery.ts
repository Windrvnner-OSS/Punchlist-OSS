/**
 * A call that sends files can reach the model service after the service took one of them out of its store (the store
 * holds a limited number, and the one used longest ago goes first). The file is still in the deal's folders, so the
 * app uploads it again from where it came from and repeats the call once (#411). Nothing is deleted to make room.
 */
import { copiedFields } from '../domain/errors';
import { noted } from '../ports/errorNotes';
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

const KEPT_FIELDS = ['providerCode', 'retryable', 'retryAfterMs', 'text', 'upload'] as const;

/** The error that ends the call, its classification and fields kept, with the first refusal beside it. */
function alongside(what: string, first: unknown, last: unknown): Error {
  const fields = (last ?? {}) as Record<string, unknown>;
  const present = KEPT_FIELDS.filter((key) => fields[key] !== undefined);
  const kept = Object.fromEntries(present.map((key) => [key, fields[key]]));
  return Object.assign(new AggregateError([first], what, { cause: last }), copiedFields(last), kept);
}

type Files = { files?: string[]; model: string };

export function withFileRecovery(service: ModelService, keeper: Pick<StoreKeeper, 'restore'>): ModelService {
  /** run the call; if the service lost a file it sends, put the files back and run it again, once */
  async function recovered<I extends Files, R>(input: I, run: (input: I) => Promise<R>): Promise<R> {
    try {
      return await run(input);
    } catch (error) {
      if (!input.files?.length || !isFileMissing(error)) throw error;
      let restored: Map<string, string>;
      try {
        restored = await keeper.restore(input.files, input.model);
      } catch (restoreError) {
        throw alongside('The file the service lost could not be uploaded again', restoreError, error);
      }
      const files = input.files.map((id) => restored.get(id) ?? id);
      // nothing to put back (the lost file is not a document of the store): the service's own answer stands
      if (files.every((id, i) => id === input.files![i])) throw error;
      // the job's later calls, and a retry of this one, start from the files now in the store
      input.files.splice(0, input.files.length, ...files);
      try {
        const answer = await run({ ...input, files });
        noted(error, 'a file the service lost was uploaded again');
        return answer;
      } catch (second) {
        throw alongside('The call failed again after the file was uploaded again', error, second);
      }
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
