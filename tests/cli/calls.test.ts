import { expect, it } from 'vitest';
import type { CallEntry } from '../../src/ports/calls';
import { make } from '../app/conversationsKit';
import { runCalls } from '../fixtures/runCalls';

it('reads calls by run, step and item and prints the complete row', async () => {
  const entry: CallEntry = {
    runId: 'run-1', step: 'draft', item: 'q-1', agent: 'draft agent', attempt: 2,
    start: '2026-01-01T00:00:00.000Z', durationMs: 8, queueWaitMs: 21,
    'gen_ai.operation.name': 'text_completion', 'gen_ai.provider.name': 'provider',
    'gen_ai.request.model': 'model', 'gen_ai.usage.input_tokens': 12, 'gen_ai.usage.output_tokens': 3,
    'error.type': '503', errors: ['HTTP 503: exact provider error'], replies: ['bad reply'],
  };
  const { store } = make({ ai: { callLog: async (filter) => {
    expect(filter).toEqual({ runId: 'run-1', step: 'draft', item: 'q-1' });
    return [entry];
  } } });
  await store.boot();
  const entries = await runCalls(store, ['--run', 'run-1', '--step', 'draft', '--item', 'q-1']);
  expect(entries).toEqual([entry]);
});
