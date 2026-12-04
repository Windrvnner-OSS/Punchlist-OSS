import { meaningLines, meaningWindows } from './meaningChunks';
import type { MeaningSearch } from './meaningSearch';

// Bound the number of finished windows sent per acknowledgment (#1823).
const BATCH_SIZE = 32;

export async function ingestMeaning(
  search: MeaningSearch | undefined, dealId: string, docId: string, windows: AsyncIterable<string>,
): Promise<boolean> {
  if (!search) return false;
  try {
    if (await search.needs(dealId, docId)) await search.put(dealId, docId, windowBatches(windows));
    return true;
  } catch {
    // Word indexing remains usable. The next pass can retry the missing frame.
    return false;
  }
}

async function* windowBatches(windows: AsyncIterable<string>): AsyncIterable<readonly string[]> {
  let batch: string[] = [];
  for await (const window of windows) {
    batch.push(window);
    if (batch.length === BATCH_SIZE) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

export async function* windowsFromUnits(units: Iterable<string>): AsyncIterable<string> {
  for (const unit of units) yield* meaningWindows(meaningLines(unit));
}

/** Finish reading a shared extraction even if the encoder stops requesting windows. */
export async function ingestWhileReading(
  search: MeaningSearch | undefined, dealId: string, docId: string, windows: AsyncIterable<string>,
): Promise<void> {
  const source = windows[Symbol.asyncIterator]();
  let failed = false;
  let extractionError: unknown;
  const next = async () => {
    try {
      return await source.next();
    } catch (error) {
      failed = true;
      extractionError = error;
      throw error;
    }
  };
  // Give inference a pull-only view so returning from its loop cannot close the source before word indexing ends.
  await ingestMeaning(search, dealId, docId, { [Symbol.asyncIterator]: () => ({ next }) });
  if (failed) throw extractionError;
  while (!(await source.next()).done) { /* the extraction counts words as it runs */ }
}
