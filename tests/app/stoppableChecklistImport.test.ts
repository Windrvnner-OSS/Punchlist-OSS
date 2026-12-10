// @vitest-environment node
// #2009: reading, reviewing and previewing a checklist import stop with their caller. A stop ends the model calls and
// is never kept as a partial review.
import { expect, it, vi } from 'vitest';
import { PreviewChecklistImport } from '../../src/app/actions/checklistImport';
import { ReadChecklistImport } from '../../src/app/actions/checklistRead';
import { fail, ok } from '../../src/domain/result';
import type { LineRead } from '../../src/domain/listRead';
import { recoveryApp } from './recoveryKit';
import { failingAtStop, hungModel, inRequest } from './stopStandIn';

const ITEMS = 300;
const lines = Array.from({ length: ITEMS }, (_, index) => `Provide the executed agreement for item ${index}`);
const text = lines.join('\n');
const reading = async () => ok({ lines: lines.map((_line, index): LineRead => ({ n: index + 1, k: 'item' })) });

async function listApp() {
  const { store } = recoveryApp();
  await store.boot();
  store.services.ai.readList = reading as never;
  store.services.ai.sameMeaning = async () => ok({ pairs: [] });
  return store;
}

it('ends a checklist read whose model call never answers when the caller stops, and reads again', async () => {
  const store = await listApp();
  const hung = hungModel();
  store.services.ai.readList = hung.call as never;
  const caller = new AbortController();
  const stopped = inRequest(caller, () => ReadChecklistImport.run(store, { text }));
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  caller.abort(new Error('The connection closed'));
  expect(await stopped).toMatchObject({ ok: false, error: { message: 'The connection closed' } });
  store.services.ai.readList = reading as never;
  expect((await ReadChecklistImport.run(store, { text })).ok).toBe(true);
});

it('stops a preview whose review calls never answer, instead of previewing a partial review', async () => {
  const store = await listApp();
  const hung = hungModel();
  store.services.ai.sameMeaning = hung.call as never;
  const caller = new AbortController();
  const stopped = inRequest(caller, () => PreviewChecklistImport.run(store, { layer: 'broad', text }));
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  caller.abort(new Error('The connection closed'));
  expect(await stopped).toMatchObject({ ok: false, error: { message: 'The connection closed' } });
  store.services.ai.sameMeaning = async () => ok({ pairs: [] });
  const again = await PreviewChecklistImport.run(store, { layer: 'broad', text });
  expect(again.ok && again.value.items).toHaveLength(ITEMS);
});

it('still previews with the failed comparison reported when the model call fails on its own', async () => {
  const store = await listApp();
  store.services.ai.sameMeaning = async () => ({ ok: false, error: { kind: 'failed', message: 'Model offline' } });
  const preview = () => PreviewChecklistImport.run(store, { layer: 'broad', text });
  const result = await inRequest(new AbortController(), preview);
  expect(result.ok).toBe(true);
});

it('keeps a comparison\'s provider failure that lands as the caller stops in the preview', async () => {
  const store = await listApp();
  const said = 'The model service said 500: internal error';
  const failing = failingAtStop(said);
  store.services.ai.sameMeaning = failing.call as never;
  const caller = new AbortController();
  const preview = inRequest(caller, () => PreviewChecklistImport.run(store, { layer: 'broad', text }));
  await vi.waitFor(() => expect(failing.calls).toBe(1));
  caller.abort(new Error('The connection closed'));
  const result = await preview;
  expect(result).toMatchObject({ ok: true, value: { errors: { same: { message: said } } } });
});


it('D2 failure text carries cause and identity (checklist review)', async () => {
  const store = await listApp();
  store.services.ai.sameMeaning = async () => fail({
    kind: 'unreachable', reason: 'stopped', message: 'Comparison stopped',
    recordId: 'comparison-record-id', cause: 'Service (model): exact refusal',
    ...{ expected: 4, actual: 7 },
  });
  const result = await inRequest(new AbortController(), () =>
    PreviewChecklistImport.run(store, { layer: 'broad', text }));
  expect(result).toMatchObject({ ok: false, error: { kind: 'failed', reason: 'stopped' } });
  const cause = !result.ok && result.error.cause;
  expect(cause).toContain('comparison-record-id');
  expect(cause).toContain('actual: 7');
  expect(cause).toContain('Service (model): exact refusal');
});

it('keeps the diagnostic fields of a partial comparison refusal', async () => {
  const store = await listApp();
  store.services.ai.sameMeaning = async () => ok({
    pairs: [],
    missed: { kind: 'unreachable', reason: 'quota', at: [1], requestId: 'comparison-request', cause: 'Spend cap' },
  });
  const result = await PreviewChecklistImport.run(store, { layer: 'broad', text });
  expect(result).toMatchObject({
    ok: true, value: { errors: { same: {
      kind: 'unreachable', reason: 'quota', requestId: 'comparison-request', cause: 'Spend cap',
    } } },
  });
  if (result.ok) expect(result.value.errors.same).not.toHaveProperty('at');
});
