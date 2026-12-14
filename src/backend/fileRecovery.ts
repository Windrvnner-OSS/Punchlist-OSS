/**
 * A call that sends files can reach the model service after the service took one of them out of its store (the store
 * holds a limited number, and the one used longest ago goes first). The file is still in the deal's folders, so the
 * app uploads it again and repeats the call once (#411). Nothing is deleted to make room.
 */
import { chained } from '../domain/errors';
import { errorText } from '../domain/result';
import type { ModelService, ModelUpload } from './service';
import type { StoreKeeper } from './storeKeeper';
import { Transcripts } from './transcriptRecovery';
import { namedFailure } from './aiFailure';

/** North answers a file it does not hold with a 404 whose code names a file (a file still processing is a 400) */
export function isFileMissing(error: unknown): boolean {
  const { status, northCode } = (error ?? {}) as { status?: number; northCode?: unknown };
  return status === 404 && typeof northCode === 'string' && /FILE/.test(northCode);
}

type Files = { files?: string[]; model: string };

export function withFileRecovery(service: ModelService, keeper: Pick<StoreKeeper, 'restore'>): ModelService {
  const transcripts = new Transcripts();
  async function restoreAll(ids: string[], model: string): Promise<Map<string, string>> {
    const now = await keeper.restore(ids.filter((id) => !transcripts.has(id)), model);
    const listed = async () => new Set((await service.list().catch((e) => { throw namedFailure(e, model); }))
      .map((f) => f.id));
    for (const id of ids.filter((held) => transcripts.has(held))) {
      const fresh = await transcripts.again(id, listed, (file) => service.upload!(file));
      if (fresh) now.set(id, fresh);
    }
    return now;
  }
  /** run the call; if the service lost a file it sends, put the files back and run it again, once */
  async function recovered<I extends Files, R>(input: I, run: (input: I) => Promise<R>): Promise<R> {
    const files = input.files?.map((id) => transcripts.current(id));
    try {
      return await run(files ? { ...input, files } : input);
    } catch (error) {
      if (!files?.length || !isFileMissing(error)) throw error;
      // another call may have uploaded a file again while this one ran: its new id is the repeat's
      const now = files.map((id) => transcripts.current(id));
      if (now.some((id, i) => id !== files[i])) return run({ ...input, files: now });
      let restored: Map<string, string>;
      try {
        restored = await restoreAll(files, input.model);
      } catch (restoreError) {
        throw chained(
          `${(restoreError as Error).message} (the file could not be uploaded again after: ${errorText(error)})`,
          restoreError,
        );
      }
      if (!restored.size) throw error;
      return run({ ...input, files: files.map((id) => restored.get(id) ?? id) });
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
      if (key === 'upload' && target.upload) {
        return async (file: ModelUpload) => {
          const id = await target.upload!(file);
          if (file.transcript) transcripts.remember(id, file);
          return id;
        };
      }
      if (key === 'remove' && target.remove) {
        return async (id: string) => {
          await target.remove(transcripts.current(id));
          transcripts.forget(id);
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
