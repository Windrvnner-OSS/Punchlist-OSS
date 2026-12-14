// @vitest-environment node
import { expect, it } from 'vitest';
import { cutOff } from '../../src/backend/limits';
import { make } from '../app/conversationsKit';
import { runCalls } from '../fixtures/runCalls';
import { points } from './checklistGapKit';
import { ask, deal, doc, Mem, setup } from './reviewKit';
import { bare, searching } from './aiKit';

it.each([
  ['prose', 'The lender should provide the agreement.', /could not be read as JSON/],
  ['cutoff', JSON.stringify({
    items: [
      { id: 'i_ffffffffffffffffffffffff', text: 'Supply it.' },
      { id: points(1)[0].id, text: 'Cut short.' },
    ],
  }), /i_ffffffffffffffffffffffff/],
])('logs the rejected phrase %s on its call row', async (kind, reply, error) => {
  const env = setup(() => {
    if (kind === 'cutoff') throw cutOff('Output limit reached', reply);
    return reply;
  }, {}, { local: new Mem() });
  const { store } = make({ ai: env.ai });
  expect((await env.ai.phrase!({ dealId: 'd1', items: points(1) })).ok).toBe(false);
  const rows = await runCalls(store, ['--step', 'phrase']);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    replies: [reply], errors: expect.arrayContaining([expect.stringMatching(error)]),
  });
});

it('logs the invalid verdict returned by the addresses correction', async () => {
  const reply = '{"verdict":"maybe","why":"Hard to say."}';
  const env = setup((_call, attempt) => attempt === 1 ? '{"verdict":"unknown"}' : reply, {}, { local: new Mem() });
  expect((await env.ai.addresses!({ dealId: 'd1', question: 'What is the ratio?', answer: 'It varies.' })).ok)
    .toBe(false);
  expect(await env.ai.callLog({ step: 'addresses' })).toEqual([
    expect.objectContaining({ replies: [], errors: [] }),
    expect.objectContaining({
      replies: [reply], errors: [expect.stringContaining('was not "yes", "partly" or "no"')],
    }),
  ]);
});

it('logs the parsed description with no usable summary', async () => {
  const reply = '{"summary":" ","keywords":["agreement"]}';
  const subject = bare(doc(1, 'Agreement.pdf'), 'agreement');
  const env = searching(() => ({ text: 'Done.', sources: [] }), 'agreement', { d1: [subject] }, {
    local: new Mem(), describes: true, describe: () => reply,
  });
  await deal(env.repo);
  await env.ai.answer(ask('Find the agreement.'));
  await env.ai.described('d1');
  expect(env.describeCalls).toHaveLength(1);
  expect(await env.ai.callLog()).toEqual(expect.arrayContaining([expect.objectContaining({
    replies: [reply], errors: [expect.stringContaining('No usable document summary')],
  })]));
});

it('logs the cutoff rejection for malformed same-meaning pairs', async () => {
  const reply = '{"pairs":[{"a":1,"b":2,"why":["Duplicate",42]},{"a":1},{"b":';
  const env = setup(() => { throw cutOff('Output limit reached', reply); }, {}, { local: new Mem() });
  await env.ai.sameMeaning!({ items: ['First question?'], against: ['Second question?'] });
  expect(await env.ai.callLog({ step: 'sameMeaning' })).toContainEqual(expect.objectContaining({
    replies: [reply], errors: expect.arrayContaining([expect.stringContaining('The reply could not be used')]),
  }));
});
