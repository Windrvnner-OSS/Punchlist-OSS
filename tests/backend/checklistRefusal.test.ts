// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { control } from '../../src/control';
import { unitRefusals } from '../../src/backend/checklistLosses';
import { checklistRun } from '../../src/backend/checklistRunState';
import { failureLog } from '../../src/backend/failureLog';
import { cutOff, tooLong } from '../../src/backend/limits';
import { classify, isGenericRefusal } from '../../src/backend/modelError';
import { processDeadlines } from '../setup/processDeadlines';
import { readHandfuls } from './checklistHandfulKit';
import { FA, TS, flagAll, isCheck, items, listOf, okReply, room } from './cutOffKit';
import { deal, doc, itemsIn, Mem, setup, val } from './reviewKit';

vi.setConfig(processDeadlines('testTimeout'));

it.each([
  ['scopes terminal refusal to the model and ordered comparison unit', 'standard'],
  ['caches a refusal reported by a repair model under the dispatch model', 'repair-route'],
])('%s', async (_name, requestedModel) => {
  const [item] = items(1);
  const clean = doc(3, 'Agreement.pdf');
  const first = doc(4, 'Agreement blackline.pdf');
  const second = doc(5, 'Alternative blackline.pdf');
  const losses = new Map();
  const calls: string[][] = [];
  const logged: unknown[] = [];
  const tooBig = Object.assign(tooLong('provider limit'), { provider: 'claude', model: 'standard' });
  const generic = classify({ provider: 'claude', status: 403, text: 'Account blocked' });
  const run = (model: string, comparison: typeof first, named = true) => readHandfuls(
    [item], [clean, comparison], {
      model, dealId: 'd1', losses, explicit: named, room: { items: 1, docs: Infinity, stuck: 0 },
      clean: new Map([[comparison.docId, clean]]),
      planned: new Map([[item.id, new Set([comparison.docId])]]),
      sizeOf: () => 1,
      isolate: async () => new Map(),
      remember: () => {},
      keepRefusal: (error) => logged.push(error),
      check: async (_rows, using) => {
        calls.push([model, ...using.map(({ name }) => name)]);
        if (model === requestedModel && comparison === first) throw tooBig;
        if (model === 'generic') throw generic;
        return new Map([[item.id, { kind: 'ok', where: [] }]]);
      },
    },
  );
  await checklistRun.run({ losses, keep: () => {} }, async () => {
    const initial = await run(requestedModel, first);
    expect(await run(requestedModel, first)).toEqual(initial);
    if (requestedModel !== 'standard') expect((await run('standard', first)).get(item.id)?.kind).toBe('ok');
    expect((await run('standard', second, false)).get(item.id)?.kind).toBe('ok');
    expect((await run('thorough', first)).get(item.id)?.kind).toBe('ok');
    if (requestedModel !== 'standard') {
      expect((await run(requestedModel, second)).get(item.id)?.kind).toBe('ok');
    }
    await run('generic', second);
    await run('generic', second);
  });
  expect(calls).toEqual([
    [requestedModel, clean.name, first.name],
    ...(requestedModel === 'standard' ? [] : [['standard', clean.name, first.name]]),
    ['standard', clean.name, second.name],
    ['thorough', clean.name, first.name],
    ...(requestedModel === 'standard' ? [] : [[requestedModel, clean.name, second.name]]),
    ['generic', clean.name, second.name], ['generic', clean.name, second.name],
  ]);
  expect(logged).toEqual([expect.objectContaining({ code: 'doctoolong', cause: tooBig }), generic, generic]);
  expect(unitRefusals(losses).has('generic')).toBe(false);
  if (requestedModel !== 'standard') expect(unitRefusals(losses).has('standard')).toBe(false);
  expect([...unitRefusals(losses).get(requestedModel)!.values()][0]).toBe(logged[0]);
});

it.each([true, false])('keeps settled rows when a suffix is generically refused (required: %s)', async (explicit) => {
  const [finished, continuing] = items(2);
  const generic = classify({ provider: 'claude', status: 403, text: 'Account blocked' });
  const attempts: number[] = [];
  const replies = await readHandfuls([finished, continuing], [FA, TS], {
    model: 'standard', explicit, room: { items: 2, docs: Infinity, stuck: 0 },
    clean: new Map(),
    planned: new Map([
      [finished.id, new Set(explicit ? [FA.docId] : [FA.docId, TS.docId])],
      [continuing.id, new Set([FA.docId, TS.docId])],
    ]),
    sizeOf: (rows) => rows.length,
    isolate: async () => new Map(),
    remember: () => {},
    keepRefusal: () => {},
    check: async (rows, docs) => {
      attempts.push(docs.length);
      if (docs.length > 1) throw tooLong('Provider limit');
      if (docs.includes(TS)) throw generic;
      return new Map(rows.map(({ id }) => [
        id, id === finished.id || explicit ? { kind: 'ok', where: [] } : { kind: 'none', need: 'Suffix' },
      ]));
    },
  });
  expect(attempts).toEqual([2, 1, 1]);
  expect(replies.get(finished.id)?.kind).toBe('ok');
  expect(replies.get(continuing.id)).toMatchObject({ kind: 'weak', last: true });
});

// A generic refusal belongs to the ask, including for rows that never reached the model.
it.each([
  [400, 'Your credit balance is too low.\nAdd credits to continue.'],
  [403, 'Access denied for this request.'],
])('a generic %i stops the first Standard checklist ask without blaming a document', async (status, providerText) => {
  let failures = 0;
  const log = failureLog(new Mem());
  const s = setup((call) => {
    if (isCheck(call.prompt) && call.model === 'standard' && failures === 0) {
      failures++;
      throw classify({ provider: 'claude', status, text: providerText });
    }
    return okReply(call);
  }, room(), { flags: flagAll, checklist: listOf(4), failures: log });
  s.svc.outputLimit = () => 1000; // The Standard reply budget fits only two rows per part.
  await deal(s.repo);
  const result = val(await s.ai.firstPass('d1'));
  const asks = s.calls.filter((call) => isCheck(call.prompt));
  expect(itemsIn(asks[0])).toHaveLength(2);
  expect(failures).toBe(1);
  expect.soft(asks.map(({ model }) => model)).toEqual(['standard']);
  expect.soft(result.unsettled).toEqual(items(4).map(({ id }) => id));
  const cause = `${control.models.service} (standard): ${providerText}`;
  expect(log.read().map(({ what, cause }) => ({ what, cause }))).toEqual([{ what: 'check ask refused', cause }]);
  const rows = val(await s.ai.checklist!('d1'));
  expect(rows).toHaveLength(4);
  for (const row of rows) {
    expect.soft(row).toMatchObject({ result: 'unsettled', why: cause });
  }
});

// A cutoff or unusable reply still leaves the existing recovery path available.
it.each(['cutoff', 'unusable'])('recovers from a first Standard %s reply', async (mode) => {
  let attempts = 0;
  const s = setup((call) => {
    if (isCheck(call.prompt) && ++attempts === 1) {
      if (mode === 'cutoff') throw cutOff('cut off', '{"items":[');
      return { items: [{ id: 'not-an-item', result: 'ok' }] };
    }
    return okReply(call);
  }, room(), { flags: flagAll, checklist: listOf(4) });
  s.svc.outputLimit = () => 1000;
  await deal(s.repo);
  expect(val(await s.ai.firstPass('d1')).unsettled).toEqual([]);
  expect(attempts).toBeGreaterThan(2);
});

it('keeps a Standard outage on the unreachable path', async () => {
  const s = setup((call) => {
    if (isCheck(call.prompt)) throw classify({ provider: 'claude', status: 503, text: 'Provider unavailable' });
    return okReply(call);
  }, room(), { flags: flagAll, checklist: listOf(4) });
  await deal(s.repo);
  expect(await s.ai.firstPass('d1')).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
});

// An upload with the same status and text as an ask refusal must not stop the checklist.
it('excludes a classified upload refusal even without a code', () => {
  const refusal = classify({ provider: 'claude', status: 400, text: 'Access denied', upload: true });
  expect(refusal).toMatchObject({ retryable: false });
  expect(isGenericRefusal(refusal)).toBe(false);
});

/** The chat model requests an indexed search before the fixture reads or cites a margin document. */
