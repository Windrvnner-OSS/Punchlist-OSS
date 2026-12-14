/**
 * A compacted agent transcript is uploaded straight to the model service, not through the store keeper. Its text is
 * kept here until the transcript is removed, so one the service lost is uploaded again like a document (#411).
 */
import type { ModelUpload } from './service';

export class Transcripts {
  private readonly texts = new Map<string, ModelUpload>();
  /** an id as a caller still holds it, to the id it has after being uploaded again */
  private readonly moved = new Map<string, string>();
  /** transcripts being uploaded again: calls that lose the same one together share the one upload */
  private readonly uploading = new Map<string, Promise<string | undefined>>();

  remember(id: string, file: ModelUpload) { this.texts.set(id, file); }
  has(id: string): boolean { return this.texts.has(id); }

  current(id: string): string {
    const next = this.moved.get(id);
    return next === undefined ? id : this.current(next);
  }

  /** the transcript is removed from the service: it and every id that led to it are forgotten */
  forget(id: string) {
    const held = this.current(id);
    this.texts.delete(held);
    for (const was of [...this.moved.keys()]) if (this.current(was) === held) this.moved.delete(was);
  }

  /** upload `id` again unless the service still lists it; resolves to the id it has now */
  async again(
    id: string, listed: () => Promise<Set<string>>, upload: (file: ModelUpload) => Promise<string>,
  ): Promise<string | undefined> {
    const going = this.uploading.get(id);
    if (going) return going;
    const file = this.texts.get(id);
    if (!file) return undefined;
    const job = (async () => {
      if ((await listed()).has(id)) return undefined;
      const newId = await upload(file);
      this.texts.delete(id);
      this.texts.set(newId, file);
      this.moved.set(id, newId);
      return newId;
    })().finally(() => this.uploading.delete(id));
    this.uploading.set(id, job);
    return job;
  }
}
