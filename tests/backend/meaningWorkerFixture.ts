import { workerData } from 'node:worker_threads';
import { setTimeout as sleep } from 'node:timers/promises';
import { serveMeaningWorker } from '../../src/desktop/meaningWorker';
import type { MeaningEncoder } from '../../src/backend/meaningSearch';

const gate = new Int32Array(workerData.gate);
const encoder: MeaningEncoder = {
  async encode(_model, _kind, texts) {
    if (texts[0] === 'exit') process.exit(1);
    if (texts[0] === 'hold' || texts[0] === 'await release') {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      if (texts[0] === 'hold') Atomics.wait(gate, 1, 0);
      else {
        while (Atomics.load(gate, 1) === 0) await sleep(1);
      }
    }
    const vectors = new Float32Array(384 * texts.length);
    for (let offset = 0; offset < vectors.length; offset += 384) vectors[offset] = 1;
    return vectors;
  },
  async dispose() {},
};

serveMeaningWorker(workerData, encoder);
