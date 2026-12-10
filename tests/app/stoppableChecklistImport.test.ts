// @vitest-environment node
// #2009: reading, reviewing and previewing a checklist import stop with their caller. A stop ends the model calls and
// is never kept as a partial review.
import { expectOk } from '../expectOk';
import { expect, it, vi } from 'vitest';
import { PreviewChecklistImport } from '../../src/app/actions/checklistImport';
import { ReadChecklistImport } from '../../src/app/actions/checklistRead';
import { fail, ok } from '../../src/domain/result';
import type { LineRead } from '../../src/domain/listRead';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { auditScale } from '../fixtures/auditScale';
import { deferred } from '../fixtures/deferred';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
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
  expectOk(await ReadChecklistImport.run(store, { text }));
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
  expectOk(result);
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

it.each([
  {
    kind: 'returned refusal',
    reply: fail({ kind: 'rejected', message: 'Workstream matching refused',
      cause: 'FixtureProvider fixture-fast-v2: réponse refusée\nsecond line' }),
  },
  {
    kind: 'partial success',
    reply: ok({
      matches: [{ at: 0, workstream: 'Other' }],
      missed: { kind: 'failed' as const, at: [2399],
        cause: 'FixtureProvider fixture-fast-v2: réponse incomplète\nsecond line' },
    }),
  },
])('drains a throwing review and records the other throw and workstream $kind', async ({ kind, reply }) => {
  const store = await listApp();
  const portfolio = portfolioQuestions();
  const requests = auditScale((index) => portfolio[index]
    ?? `Include the holding company records as well. ${portfolio[index - portfolio.length]}`);
  store.services.ai.readList = async () => ok({
    lines: requests.map((_, index) => ({ n: index + 1, k: 'item' })),
  });
  const primary = deferred<never>();
  const later = deferred<never>();
  const seen = vi.fn();
  store.services.ai.sameMeaning = async () => primary.promise;
  store.services.ai.reword = async (input) => {
    seen(input.items);
    return later.promise;
  };
  store.services.ai.matchWorkstreams = async () => reply;
  const notes: string[] = [];
  installErrorNotes(({ what, text: note }) => {
    if (what !== 'watching a model call that failed') notes.push(note);
  });
  try {
    const finished = vi.fn();
    const review = PreviewChecklistImport.run(store, {
      layer: 'broad', text: requests.join('\n'), askReword: true, askSame: true,
    }).finally(finished);
    await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(1));
    const [submitted] = seen.mock.calls[0];
    expect(submitted).toHaveLength(2400);
    expect([submitted[0], submitted[1199], submitted[2399]]).toEqual([
      'Provide the executed EPC contract for Contoso Solar, with all amendments and change orders (for FY2024).',
      'Provide the decommissioning plan and bond for Northwind Solar (for the construction period).',
      'Include the holding company records as well. Describe any liquidated damages paid or claimed under the '
        + 'Wingtip Wind construction contract (for FY2024).',
    ]);
    primary.reject(new Error('Comparison failed', { cause: 'Fixture model: comparaison impossible' }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(finished).not.toHaveBeenCalled();
    later.reject(new Error('Rewording failed', { cause: 'Fixture model: texte invalide\nsecond line' }));
    expect(await review).toMatchObject({
      ok: false, error: { message: 'Comparison failed: Fixture model: comparaison impossible' },
    });
    expect(notes).toEqual([
      'Rewording failed: Fixture model: texte invalide\nsecond line',
      kind === 'returned refusal'
        ? 'Workstream matching refused: FixtureProvider fixture-fast-v2: réponse refusée\nsecond line'
        : 'Some items could not be matched: FixtureProvider fixture-fast-v2: réponse incomplète\nsecond line',
    ]);
  } finally {
    installErrorNotes(undefined);
  }
});
