// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { cutOff } from '../../src/backend/limits';
import type { TokenUse } from '../../src/backend/service';
import { usageLog } from '../../src/backend/usageLog';
import type { UsageLine } from '../../src/ports/usage';
import { deal, doc, itemsIn, Mem, nth, OK, qid, setup, val, type Call } from './reviewKit';

const room = Array.from({ length: 70 }, (_, index) => doc(index + 1, `Facility ${index + 1}.pdf`));
const items = Array.from({ length: 2_100 }, (_, index) => ({
  id: `c${index + 1}`, text: `Facility condition ${index + 1}`,
}));
const conflicts = new Set(items.filter((_, index) => index % 17 === 0).map((item) => item.text));

function result(call: Call) {
  return { items: itemsIn(call).map(({ tag, text }) => conflicts.has(text) ? {
    id: tag, result: 'finding', title: `${text} differs from the term sheet`, workstream: 'Legal',
    body: ['The terms differ. [^1]'], sources: [{ doc: nth(call, 1), page: 2 }],
  } : { id: tag, ...OK(call) }) };
}

const tallied = (lines: UsageLine[]) => lines.reduce((sum, line) => ({
  calls: sum.calls + line.calls, input: sum.input + line.inputTokens, output: sum.output + line.outputTokens,
  cacheRead: sum.cacheRead + line.cacheReadTokens, cacheWrite: sum.cacheWrite + line.cacheWriteTokens,
  unreported: sum.unreported + line.unreported,
}), { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unreported: 0 });

describe('keeps all reported tokens across a first pass and recheck', { concurrent: false, shuffle: false }, () => {
  const local = new Mem();
  let cutBatch: string[] = [];
  let splitSeen = false;
  let retried = false;
  const s = setup((call) => {
    const tags = itemsIn(call).map((item) => item.tag);
    if (!cutBatch.length && tags.length > 1) {
      cutBatch = tags;
      throw cutOff('Reply cut off');
    }
    if (tags.length && tags.length < cutBatch.length && tags.every((tag) => cutBatch.includes(tag))) {
      splitSeen = true;
    }
    return result(call);
  }, { d1: room }, {
    shared: new Mem(), local, installId: 'pc', usage: usageLog(local).append,
    flags: (item) => conflicts.has(item.text) ? 'finding' : undefined,
    checklist: () => ({ broad: items, product: [], sector: [] }),
  });
  const reported: TokenUse[] = [];
  s.svc.usageOf = () => {
    const use = { input: 20 + reported.length % 7, output: 10, cacheRead: 3, cacheWrite: 2 };
    reported.push(use);
    return use;
  };
  const complete = s.svc.complete.bind(s.svc);
  s.svc.complete = async (input, report) => {
    const reply = await complete(input, report);
    if (!retried) {
      retried = true;
      return '';
    }
    return reply;
  };
  it('runs a first pass with paid retries and splits', async () => {
    await deal(s.repo);
    const questions = items.map((item, index) => ({
      id: qid(index), dealId: 'd1', n: index + 1, text: item.text, response: '',
    }));
    val(await s.repo.transaction({
      writes: questions.map((data) => ({ kind: 'question', id: data.id, data, expectedRev: null })),
      index: { dealId: 'd1', add: questions.map(({ id }) => ({ kind: 'question', id })) },
    }));
    val(await s.ai.firstPass('d1'));
  }, 10_000);

  it('counts every reported token after checking again', async () => {
    val(await s.ai.checkAll({ dealId: 'd1' }));
    await s.ai.settled();

    expect(val(await s.repo.list('question', 'd1'))).toHaveLength(2_100);
    expect(val(await s.repo.list('finding', 'd1'))).toHaveLength(conflicts.size);
    expect(retried && splitSeen).toBe(true);
    const entries = await s.ai.usageLog();
    const runs = entries.flatMap((entry) => 'run' in entry ? [entry] : []);
    expect(runs).toHaveLength(entries.length);
    expect(runs.map((entry) => entry.run)).toEqual(expect.arrayContaining(['firstPass', 'checkAll']));
    const expected = {
      calls: reported.length, input: reported.reduce((sum, use) => sum + use.input, 0),
      output: reported.length * 10, cacheRead: reported.length * 3, cacheWrite: reported.length * 2, unreported: 0,
    };
    expect(reported).toHaveLength(s.svc.calls.length);
    expect(tallied(runs.flatMap((entry) => entry.calls))).toEqual(expected);
    expect(tallied(s.ai.usage())).toEqual(expected);
  }, 10_000);
});

it('keeps a paid run visible if the log cannot save it', async () => {
  const local = new Mem();
  local.append = () => { throw new Error('Disk full'); };
  const s = setup(() => ({ text: 'Facility terms.', sources: [] }), { d1: room }, {
    local, usage: usageLog(local).append,
  });
  s.svc.usageOf = () => ({ input: 20, output: 10 });
  await deal(s.repo);
  val(await s.ai.answer({ dealId: 'd1', message: 'What are the terms?', history: [], model: 'standard' }));
  expect(await s.ai.usageLog({ dealId: 'd1' })).toEqual([{
    error: 'Could not save usage log entry: Disk full',
    entry: expect.objectContaining({
      run: 'answer', dealId: 'd1', calls: s.ai.usage(),
    }),
  }]);
  expect(await s.ai.usageLog({ dealId: 'other' })).toEqual([]);
});
