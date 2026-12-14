// @vitest-environment node
import { searchUnresolved } from '../../src/app/searchUnresolved';
import { make } from '../app/conversationsKit';
import { runCalls } from '../fixtures/runCalls';
import type { Question } from '../../src/domain/model';
import type { Unresolved } from '../../src/app/state';
import { Mem } from './reviewKit';
import { expectOk } from '../expectOk';
import { expect, it } from 'vitest';
import { deal, doc, earlierFinds, finding, qid, setup, val } from './reviewKit';
import { fakeEncoder, start } from './meaningIndexKit';
import { meaningModelSpec } from '../../src/backend/meaningModels';

const exact = { id: qid('901'), text: 'Please provide the audited accounts of Seabrook for 2025.' };
const other = { id: qid('902'), text: 'Please provide the audited accounts of Seabrook for 2024.' };

it('uses the existing Q&A tool and rejects a different reporting period', async () => {
  const search = earlierFinds('Seabrook accounts', /Seabrook for 2025/);
  const env = setup((call) => {
    expect(call.system).toContain('Err on the side of caution');
    return search(call);
  }, {});
  const check = (questions: typeof exact[]) => env.ai.askedAlready?.({
    dealId: 'd1', point: 'Seabrook financial audit for 2025', questions,
  });
  expect(await check([other])).toEqual({ ok: true, value: null });
  expect(await check([other, exact])).toEqual({ ok: true, value: exact.id });
});

it('finds a paraphrase with no shared keywords when local meaning search is available', async () => {
  const encoder = accountsEncoder();
  const search = earlierFinds('Financial statements', /Seabrook for 2025/);
  const env = setup(search, {}, { meaning: start('small', encoder), searchPage: 1 });
  const decoy = { id: qid('903'), text: 'Please provide the incorporation certificate.' };
  const result = await env.ai.askedAlready?.({
    dealId: 'd1', point: 'Financial statements', questions: [decoy, exact],
  });
  expect(result && val(result)).toBe(exact.id);
});

function accountsEncoder() {
  const encoder = fakeEncoder();
  encoder.encode.mockImplementation(async (model, _kind, texts) => {
    const width = meaningModelSpec(model).dimensions;
    const vectors = new Float32Array(width * texts.length);
    for (const [index, text] of texts.entries()) {
      vectors[index * width + (/financial statements|audited accounts/i.test(text) ? 0 : 1)] = 1;
    }
    return vectors;
  });
  return encoder;
}

it('ranks a finding by its body without a keyword match', async () => {
  const search = { tool: 'search', what: 'findings', query: 'Financial statements' };
  const env = setup((call) => call.prompt.includes('You searched findings') ? { text: 'Done' } : search,
    { d1: [doc(1, 'Memo.pdf')] }, { meaning: start('small', accountsEncoder()), searchPage: 1 });
  await deal(env.repo);
  await finding(env.repo, 'f_1', 'Permits missing', { body: ['Building consent not yet received.'] });
  await finding(env.repo, 'f_2', 'Disclosure deficiency', { body: ['Audited accounts not yet received.'] });
  expectOk(await env.ai.answer({ dealId: 'd1', message: 'Review the filings.', history: [], model: 'standard' }));
  expect(env.calls.at(-1)?.prompt).toContain('Audited accounts not yet received.');
  expect(env.calls.at(-1)?.prompt).not.toContain('Building consent not yet received.');
});

it('retries an answer given without searching and refuses it after the configured attempts', async () => {
  const env = setup(() => ({ text: 'None.' }), {}, { retry: { retries: 2, waitMs: 0 } });
  const result = await env.ai.askedAlready!({ dealId: 'd1', point: exact.text, questions: [exact] });
  expect(result.ok).toBe(false);
  expect(env.calls).toHaveLength(3);
});

it('uses keywords when the optional local meaning model files are absent', async () => {
  const encoder = fakeEncoder();
  encoder.encode.mockRejectedValue(Object.assign(new Error('Model files are missing'), { code: 'missingModel' }));
  const env = setup(earlierFinds('Seabrook', /Seabrook for 2025/), {}, { meaning: start('small', encoder) });
  const result = await env.ai.askedAlready!({ dealId: 'd1', point: exact.text, questions: [exact] });
  expect(val(result)).toBe(exact.id);
});

it('refuses to decide none when an eligible question could not be indexed', async () => {
  const encoder = accountsEncoder();
  const encode = encoder.encode.getMockImplementation()!;
  encoder.encode.mockImplementation(async (model, kind, texts) => {
    if (kind === 'passage' && texts.some((text) => text.includes(exact.text))) throw new Error('Passage failed');
    return encode(model, kind, texts);
  });
  const env = setup(earlierFinds('Financial statements', /Seabrook for 2025/), {}, {
    meaning: start('small', encoder), retry: { retries: 2, waitMs: 0 },
  });
  const questions = [{ id: qid('903'), text: 'Please provide the incorporation certificate.' }, exact];
  const result = await env.ai.askedAlready!({ dealId: 'd1', point: 'Financial statements', questions });
  expect(result).toMatchObject({ ok: false, error: { kind: 'failed' } });
});

it('writes default-config unresolved search rows for all 120 checklist gaps', async () => {
  const env = setup(earlierFinds('Seabrook', /incorporation certificate/), {}, { local: new Mem() });
  const { store } = make({ ai: env.ai });
  const pool = [exact, ...Array.from({ length: 2000 }, (_, index) => ({
    id: qid(index + 1000), text: `Please confirm the permit timetable for site ${index}.`,
  }))] as Question[];
  const points: Unresolved[] = Array.from({ length: 120 }, (_, index) => ({
    kind: 'gap', itemId: `item_${index}`, key: `i:item_${index}`, what: exact.text, need: '', workstream: 'Legal',
  }));
  const result = await searchUnresolved(store, 'd1', points, pool);
  expect(result.ask).toHaveLength(points.length);
  const all = await env.ai.callLog();
  expect.soft(all).toHaveLength(points.length * 2);
  const entries = await runCalls(store, ['--step', 'askedAlready']);
  expect(entries).toHaveLength(points.length * 2);
  for (const { itemId } of points) {
    expect(entries.filter((entry) => 'item' in entry && entry.item === itemId)).toMatchObject([
      { step: 'askedAlready', agent: 'askedAlready' }, { step: 'askedAlready', agent: 'askedAlready' },
    ]);
  }
});

it('starts an unresolved search ahead of 42 waiting background drafts', async () => {
  const { createGate } = await import('../../src/backend/modelGate');
  const gate = createGate({ max: () => 1 });
  const env = setup(earlierFinds('Seabrook', /incorporation certificate/), {}, { gate });
  const { store } = make({ ai: env.ai });
  const running = Promise.withResolvers<void>();
  const order: string[] = [];
  const drafts = env.ai.jobs.map(Array.from({ length: 43 }, (_, index) => index), async (index) => {
    if (index === 0) await running.promise;
    order.push('draft');
  }, undefined, 0);
  const point: Unresolved = {
    kind: 'gap', itemId: 'item', key: 'i:item', what: exact.text, need: '', workstream: 'Legal',
  };
  const search = searchUnresolved(store, 'd1', [point], [exact as Question], {
    count: (remaining) => { if (!remaining) order.push('search'); },
  });
  expect(order).toEqual([]);
  running.resolve();
  await Promise.all([drafts, search]);
  expect(order).toEqual(['draft', 'search', ...Array<string>(42).fill('draft')]);
});
