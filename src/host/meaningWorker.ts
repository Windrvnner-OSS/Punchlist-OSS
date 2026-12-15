import { on } from 'node:events';
import { type MessagePort, parentPort } from 'node:worker_threads';
import { openMeaningIndex } from '../backend/meaningIndex';
import { meaningModelSpec } from '../backend/meaningModels';
import { MeaningShare, meaningShareKey } from '../backend/meaningShare';
import type { MeaningEncoder, MeaningSearch } from '../backend/meaningSearch';
import { installErrorNotes } from '../ports/errorNotes';
import { errorText } from '../domain/result';
import type { MeaningReply, MeaningRequest, MeaningWorkerOptions } from './meaningWorkerClient';

async function* receiveBatches(port: MessagePort): AsyncIterable<readonly string[]> {
  const messages = on(port, 'message', { close: ['close'] });
  try {
    while (true) {
      port.postMessage('pull');
      const next = await messages.next();
      if (next.done) throw new Error('Meaning indexing was canceled.');
      const [batch] = next.value as [readonly string[] | null];
      if (batch === null) return;
      yield batch;
    }
  } finally {
    await messages.return?.();
  }
}

async function handle(search: MeaningSearch, request: MeaningRequest): Promise<unknown> {
  switch (request.kind) {
    case 'needs': return search.needs(request.dealId, request.docId, request.pass);
    case 'missing': return search.missing(request.dealId, request.docIds, request.pass);
    case 'adopt': return search.adopt(request.dealId, request.docIds, request.pass);
    case 'put': {
      try {
        await search.put(request.dealId, request.docId, receiveBatches(request.port));
      } finally {
        request.port.close();
      }
      return;
    }
    case 'cover': return search.cover(request.dealId, request.coverage, request.pass);
    case 'rank': return search.rank(request.dealId, request.query, request.docIds);
    case 'scoreCandidatePairs': return search.scoreCandidatePairs(request.dealId, request.pairs, request.known);
    case 'endPass': return search.endPass(request.pass);
    case 'endIngestion': return search.endIngestion();
    case 'close': return search.close();
  }
}

function workerIndex(options: MeaningWorkerOptions, encoder: MeaningEncoder): MeaningSearch {
  const { localPath, model, modelPath, sharedPath, retries } = options;
  // The index calls this inside its per-pass try so a failed key or folder still allows local indexing.
  const shared = sharedPath ? () => new MeaningShare(
    sharedPath, model, meaningShareKey(modelPath), meaningModelSpec(model).dimensions,
  ) : undefined;
  return openMeaningIndex({ localPath, model, encoder, shared, retry: { retries } });
}

export function serveMeaningWorker(
  options: MeaningWorkerOptions, encoder: MeaningEncoder, search?: MeaningSearch,
): void {
  const port = parentPort;
  if (!port) throw new Error('Meaning search requires a worker thread.');
  const reply = (message: MeaningReply) => port.postMessage(message);
  installErrorNotes((note) => reply({ note }));
  const index = search ?? workerIndex(options, encoder);
  port.on('message', async ({ id, request }: { id: number; request: MeaningRequest }) => {
    try {
      reply({ id, value: await handle(index, request) });
    } catch (error) {
      const missingModel = (error as NodeJS.ErrnoException | null)?.code === 'missingModel';
      reply({ id, error: errorText(error), ...(missingModel && { code: 'missingModel' }) });
    } finally {
      if (request.kind === 'close') port.close();
    }
  });
}
