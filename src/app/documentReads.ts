import { fail, ok, settled, type Result } from '../domain/result';
import type { State } from './state';

type DocumentBucket<T> = Record<string, T>;

export class DocumentRead<T> {
  private readonly pending = new Map<string, Promise<Result<void>>>();

  constructor(
    private readonly read: (dealId: string, docId: string) => Promise<Result<T>>,
    private readonly cache: () => DocumentBucket<T>,
    private readonly publish: (rows: DocumentBucket<T>) => void,
  ) {}

  load(dealId: string, docId: string): Promise<Result<void>> {
    const key = `${dealId}|${docId}`;
    if (this.cache()[key] !== undefined) return Promise.resolve(ok(undefined));
    const pending = this.pending.get(key);
    if (pending) return pending;
    const request: Promise<Result<void>> = Promise.resolve().then(async () => {
      const result = await settled(() => this.read(dealId, docId));
      if (this.pending.get(key) !== request) {
        return fail({ kind: 'conflict', message: 'The document list changed. Open it again to refresh.' });
      }
      this.pending.delete(key);
      if (!result.ok) return result;
      this.publish({ ...this.cache(), [key]: result.value });
      return ok(undefined);
    });
    this.pending.set(key, request);
    return request;
  }

  invalidate(dealId: string): void {
    for (const key of this.pending.keys()) {
      if (key.startsWith(`${dealId}|`)) this.pending.delete(key);
    }
  }
}

export function withoutDocumentReads(state: Pick<State, 'drafts' | 'places'>, dealId: string) {
  const keep = ([key]: [string, unknown]) => !key.startsWith(`${dealId}|`);
  const drafts = Object.fromEntries(Object.entries(state.drafts).filter(keep));
  const places = Object.fromEntries(Object.entries(state.places).filter(keep));
  if (Object.keys(drafts).length !== Object.keys(state.drafts).length
    || Object.keys(places).length !== Object.keys(state.places).length) return { drafts, places };
}
