import { meaningLines, meaningWindows } from './meaningChunks';
import type { MeaningSearch } from './meaningSearch';
import { noted } from '../ports/errorNotes';
import { control } from '../control';

export async function ingestMeaning(
  search: MeaningSearch | undefined, dealId: string, docId: string, windows: AsyncIterable<string>,
): Promise<boolean> {
  if (!search) return false;
  try {
    if (await search.needs(dealId, docId)) await search.put(dealId, docId, windowBatches(windows));
    return true;
  } catch (error) {
    noted(error, 'indexing a document for search');
    // Word indexing remains usable. The next pass can retry the missing frame.
    return false;
  }
}

async function* windowBatches(windows: AsyncIterable<string>): AsyncIterable<readonly string[]> {
  let batch: string[] = [];
  for await (const passage of windows) {
    batch.push(passage);
    if (batch.length === control.limits.meaningIngestBatch) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

export async function* windowsFromUnits(units: Iterable<string>): AsyncIterable<string> {
  for (const unit of units) yield* meaningWindows(meaningLines(unit));
}
