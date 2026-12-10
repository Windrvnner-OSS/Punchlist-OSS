import { meaningLines, meaningWindows } from './meaningChunks';
import type { MeaningSearch } from './meaningSearch';
import { noted } from '../ports/errorNotes';

// Bound the number of finished Stores sent per acknowledgment (#1823).
const BATCH_SIZE = 32;

export async function ingestMeaning(
  search: MeaningSearch | undefined, dealId: string, docId: string, windows: AsyncIterable<string>,
): Promise<boolean> {
  if (!search) return false;
  return await ingestMeaningFrame(search, dealId, docId, windows) === 'indexed';
}

export async function ingestMeaningFrame(
  search: MeaningSearch, dealId: string, docId: string, windows: AsyncIterable<string>,
): Promise<'indexed' | 'failed' | 'missingModel'> {
  try {
    if (await search.needs(dealId, docId)) await search.put(dealId, docId, windowBatches(windows));
    return 'indexed';
  } catch (error) {
    noted(error, 'indexing a document for search');
    // Word indexing remains usable. The next pass can retry the missing frame.
    return (error as NodeJS.ErrnoException | null)?.code === 'missingModel' ? 'missingModel' : 'failed';
  }
}

async function* windowBatches(windows: AsyncIterable<string>): AsyncIterable<readonly string[]> {
  let batch: string[] = [];
  for await (const passage of windows) {
    batch.push(passage);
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
