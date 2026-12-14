/**
 * A call that sends files can reach the model service after the service took one of them out of its store (the store
 * holds a limited number, and the one used longest ago goes first). The file is still in the deal's folders, so the
 * app uploads it again and repeats the call once (#411). Nothing is deleted to make room. A conversation transcript is
 * the agent's own file and is put back by the agent (agentTalk.ts).
 */
import { chained } from '../domain/errors';
import { errorText } from '../domain/result';
import type { ModelService } from './service';
import type { StoreKeeper } from './storeKeeper';

/** North answers a file it does not hold with a 404 whose code names a file (a file still processing is a 400) */
export function isFileMissing(error: unknown): boolean {
  const { status, northCode } = (error ?? {}) as { status?: number; northCode?: unknown };
  return status === 404 && typeof northCode === 'string' && /FILE/.test(northCode);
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
        throw chained(
          `${(restoreError as Error).message} (the file could not be uploaded again after: ${errorText(error)})`,
          restoreError,
        );
      }
      const files = input.files.map((id) => restored.get(id) ?? id);
      // nothing to put back (the lost file is not a document of the store): the service's own answer stands
      if (files.every((id, i) => id === input.files![i])) throw error;
      return run({ ...input, files });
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
