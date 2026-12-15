import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { openMeaningIndex } from '../../src/backend/meaningIndex';
import type { MeaningShare } from '../../src/backend/meaningShare';
import { meaningModelSpec } from '../../src/backend/meaningModels';
import type { MeaningEncoder, MeaningSearch } from '../../src/backend/meaningSearch';
import type { MeaningModel } from '../../src/domain/meaningSearch';
import { sha256 } from '../../src/domain/sha256';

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
  await index.cover(dealId, { docIds: ids, completeListing: true }, 1);
}

export function sharedIndex(
  name: string, shared: () => MeaningShare | undefined, model: MeaningModel = 'small',
) {
  const encode = vi.fn<MeaningEncoder['encode']>(async (tier, _kind, texts) => {
    const { dimensions } = meaningModelSpec(tier);
    const vectors = new Float32Array(dimensions * texts.length);
    for (const [index, text] of texts.entries()) {
      const axis = Number.parseInt(sha256(text).slice(0, 4), 16) % dimensions;
      vectors[index * dimensions + axis] = 1;
    }
    return vectors;
  });
  const options = {
    localPath: path.join(localPath, name), model, encoder: { encode, dispose: async () => {} }, shared,
  };
  const index = openMeaningIndex(options);
  opened.push(index);
  return { index, encode };
}
