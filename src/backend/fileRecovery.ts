/**
 * A call that sends files can reach the model service after the service took one of them out of its store (the store
 * holds a limited number, and the one used longest ago goes first). The file is still in the deal's folders, so the
 * app uploads it again and repeats the call once (#411). Nothing is deleted to make room.
 */
import { chained } from '../domain/errors';
import { errorText } from '../domain/result';
import type { ModelService, ModelUpload } from './service';
import type { StoreKeeper } from './storeKeeper';

/** North answers a file it does not hold with a 404 whose code names a file (a file still processing is a 400) */
export function isFileMissing(error: unknown): boolean {
  const { status, northCode } = (error ?? {}) as { status?: number; northCode?: unknown };
  return status === 404 && typeof northCode === 'string' && /FILE/.test(northCode);
}

type Files = { files?: string[]; model: string };

export function withFileRecovery(service: ModelService, keeper: Pick<StoreKeeper, 'restore'>): ModelService {
  // A compacted agent transcript is uploaded straight to the service, not through the keeper: its text is kept here
  // until it is removed, so a lost one is uploaded again like a document.
  const transcripts = new Map<string, ModelUpload>();
  /** a transcript's id as a caller still holds it, to the id it has after being uploaded again */
  const moved = new Map<string, string>();
  const current = (id: string): string => moved.has(id) ? current(moved.get(id)!) : id;
  /** transcripts being uploaded again: calls that lose the same one together share the one upload */
  const uploading = new Map<string, Promise<string>>();
  function uploadAgain(id: string, file: ModelUpload): Promise<string> {
    const going = uploading.get(id) ?? service.upload!(file).then((fresh) => {
      transcripts.delete(id);
      transcripts.set(fresh, file);
      moved.set(id, fresh);
      return fresh;
    }).finally(() => uploading.delete(id));
    uploading.set(id, going);
    return going;
  }
  async function restoreAll(ids: string[], model: string): Promise<Map<string, string>> {
    const now = await keeper.restore(ids.filter((id) => !transcripts.has(id)), model);
    const lost = ids.filter((id) => transcripts.has(id));
    if (!lost.length) return now;
    const stored = new Set((await service.list()).map((f) => f.id));
    for (const id of lost.filter((held) => !stored.has(held))) now.set(id, await uploadAgain(id, transcripts.get(id)!));
    return now;
  }
  /** run the call; if the service lost a file it sends, put the files back and run it again, once */
  async function recovered<I extends Files, R>(input: I, run: (input: I) => Promise<R>): Promise<R> {
    const files = input.files?.map(current);
    try {
      return await run(files ? { ...input, files } : input);
    } catch (error) {
      if (!files?.length || !isFileMissing(error)) throw error;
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
        const talk = target.converse;
        return (input: Parameters<NonNullable<ModelService['converse']>>[0], ...rest: unknown[]) =>
          recovered(input, (next) => (talk as (...a: unknown[]) => ReturnType<typeof talk>).call(target, next, ...rest));
      }
      if (key === 'upload' && target.upload) {
        return async (file: ModelUpload) => {
          const id = await target.upload!(file);
          if (file.transcript) transcripts.set(id, file);
          return id;
        };
      }
      if (key === 'remove' && target.remove) {
        return async (id: string) => {
          const held = current(id);
          await target.remove(held);
          transcripts.delete(held);
          for (const [was, now] of moved) if (now === held) moved.delete(was);
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
