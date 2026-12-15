import { workerData } from 'node:worker_threads';
import { waitForAtomics } from '../fixtures/atomics';
import { openMeaningIndex } from '../../src/backend/meaningIndex';
import { MeaningShare } from '../../src/backend/meaningShare';
import { serveMeaningWorker } from '../../src/host/meaningWorker';
import type { MeaningEncoder } from '../../src/backend/meaningSearch';

const gate = new Int32Array(workerData.gate);
const encoder: MeaningEncoder = {
  async encode(_model, _kind, texts) {
    if (texts[0] === 'exit') process.exit(1);
    if (texts[0] === 'hold' || texts[0] === 'await release') {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      if (texts[0] === 'hold') Atomics.wait(gate, 1, 0);
      else await waitForAtomics(gate, 1, 0);
    }
    const vectors = new Float32Array(384 * texts.length);
    for (let offset = 0; offset < vectors.length; offset += 384) vectors[offset] = 1;
    return vectors;
  },
  async dispose() {},
};

const { localPath, vectorShare } = workerData;
const shared = vectorShare ? () => new MeaningShare(vectorShare, 'small', '0123456789abcdef', 384) : undefined;
const search = openMeaningIndex({ localPath, model: 'small', encoder, shared, retry: { retries: workerData.retries } });
serveMeaningWorker(workerData, encoder, search);
