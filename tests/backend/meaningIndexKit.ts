import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { openMeaningIndex } from '../../src/backend/meaningIndex';
import { meaningModelSpec } from '../../src/backend/meaningModels';
import type { MeaningEncoder, MeaningSearch } from '../../src/backend/meaningSearch';
import type { MeaningModel } from '../../src/domain/meaningSearch';

export let localPath: string;
const opened: MeaningSearch[] = [];
export const dealId = 'acquisition';
export const ids = ['credit-agreement', 'disclosure-schedule'];

beforeEach(() => {
  localPath = fs.mkdtempSync(path.join(os.tmpdir(), 'meaning-index-'));
});
afterEach(async () => {
  for (const index of opened.splice(0)) await index.close();
  fs.rmSync(localPath, { recursive: true, force: true });
});

export function unit(model: MeaningModel) {
  const vector = new Float32Array(meaningModelSpec(model).dimensions);
  vector[0] = 1;
  return vector;
}

export function fakeEncoder() {
  return {
    encode: vi.fn(async (model: MeaningModel, _kind: 'query' | 'passage', _texts: readonly string[]) => unit(model)),
    dispose: vi.fn(async () => {}),
  };
}

export function start(model: MeaningModel = 'medium', encoder: MeaningEncoder = fakeEncoder(), idleMs = 60_000) {
  const index = openMeaningIndex({ localPath, model, encoder, idleMs, retry: { waitMs: 0 } });
  opened.push(index);
  return index;
}

export async function* passages() {
  yield ['Borrowings mature five years from closing.'];
}

export async function fill(index: MeaningSearch) {
  for (const docId of ids) await index.put(dealId, docId, passages());
  await index.cover(dealId, { docIds: ids, completeListing: true });
}
