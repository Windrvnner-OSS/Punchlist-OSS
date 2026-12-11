/** Every AI call is asked again quietly before a failure is shown (decisions: Retries; src/backend/retry.ts). */
import { beforeAll, describe, it, expect, vi } from 'vitest';
import { expectOk } from '../expectOk';
import { retrier, curable } from '../../src/backend/retry';
import { setup, val, deal, doc, OK, itemsIn, Mem, agentReads, runState, type Call, nth } from './reviewKit';
import type { Checklist } from '../../src/backend/ai';
import { installErrorNotes, noted } from '../../src/ports/errorNotes';

const setting = vi.hoisted(() => ({ aiRetries: undefined as number | undefined }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = {
    ...actual.control.limits,
    get aiRetries() { return setting.aiRetries ?? actual.control.limits.aiRetries; },
  };
  return { ...actual, control: { ...actual.control, limits } };
});

const fail = (extra: object = {}) => Object.assign(new Error('said 500: internal'), extra);

it.each([false, true])('retries on the default clock for empty=%s', async (empty) => {
  vi.useFakeTimers();
  try {
    const started = Date.now();
    const times: number[] = [];
    const result = retrier()(async () => {
      times.push(Date.now() - started);
      if (times.length === 3) return 'ok';
      if (empty) return ' ';
      throw fail();
    }, (reply) => !reply.trim());
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBe('ok');
    expect(times).toEqual([0, 2000, 6000]);
  } finally {
    vi.useRealTimers();
  }
});

describe('the retry policy', () => {
  it.each([[0, 1], [4, 5]])('uses %i retries from the control file for %i attempts', async (retries, attempts) => {
    const previous = setting.aiRetries;
    setting.aiRetries = retries;
    try {
      const retried = retrier({ sleep: async () => {} });
      let asked = 0;
      const reply = await retried(async () => {
        asked++;
        return '';
      }, (value) => value === '');
      expect(reply).toBe('');
      expect(asked).toBe(attempts);
    } finally {
      setting.aiRetries = previous;
    }
  });

  it('asks a failed or empty call again, waiting longer each time, and gives the last reply or error when the tries are used up', async () => {
    const waits: number[] = []; const retried = retrier({ retries: 2, waitMs: 2000, sleep: async (ms) => { waits.push(ms); } });
    let n = 0; expect(await retried(async () => { if (++n === 1) throw fail(); return 'ok'; })).toBe('ok'); expect(n).toBe(2); expect(waits).toEqual([2000]);
    n = 0; waits.length = 0; expect(await retried(async () => (++n < 3 ? '  ' : 'ok'), (r) => !r.trim())).toBe('ok'); expect(waits).toEqual([2000, 4000]);
    n = 0; expect(await retried(async () => { n++; return ''; }, (r) => !r)).toBe(''); expect(n).toBe(3);   // still empty: returned as it is, for the caller to treat as it always has
    n = 0; await expect(retried(async () => { n++; throw fail(); })).rejects.toThrow(/500/); expect(n).toBe(3);
  });

  it('what has its own path is not asked again: unreachable, cut off, too long, gone, a spent search, a sign-in, a request refused as asked', async () => {
    for (const e of [fail({ code: 'unreachable' }), fail({ code: 'cutoff' }), fail({ code: 'toolong' }), fail({ code: 'gone' }), fail({ code: 'spent' }), fail({ signedOut: true }), fail({ status: 400 }), fail({ status: 404 }), fail({ status: 422 })]) {
      expect(curable(e)).toBe(false);
      let n = 0; const retried = retrier({ retries: 2, sleep: async () => {} });
      await expect(retried(async () => { n++; throw e; })).rejects.toBe(e); expect(n).toBe(1);
    }
    for (const e of [fail(), fail({ status: 500 }), fail({ status: 503 }), new SyntaxError('Unexpected end of JSON input'), new Error('declined to answer this'), null, undefined]) expect(curable(e)).toBe(true);
  });

  it('records both failed attempts before a successful reply', async () => {
    const record = vi.fn();
    installErrorNotes(record);
    try {
      const first = fail({ provider: 'test-provider', model: 'test-model' });
      const second = new Error('service said: try again\n整');
      const go = vi.fn<() => Promise<string>>()
        .mockRejectedValueOnce(first)
        .mockRejectedValueOnce(second)
        .mockResolvedValueOnce('ready');
      await expect(retrier({ retries: 2, sleep: async () => {} })(go)).resolves.toBe('ready');
      expect(record.mock.calls.map(([note]) => note.text)).toEqual([
        'test-provider (test-model): said 500: internal',
        second.message,
      ]);
    } finally {
      installErrorNotes(undefined);
    }
  });

  it('every call gets its retries, however many calls before it failed', async () => {
    const retried = retrier({ retries: 2, sleep: async () => {} });
    let tries = 0;
    const call = () =>
      retried(async () => {
        tries++;
        throw fail();
      }).catch((error) => {
        noted(error, 'a retried call that fails');
        return 'failed';
      });
    for (let i = 0; i < 10; i++) await call();
    expect(tries).toBe(10 * 3);                                                   // each of the ten had its two retries
    expect(retried.retries()).toBe(2);
    // what the chat asks before a new conversation
    expect(retrier({ retries: 0 }).retries()).toBe(0);
  });

  it('a doubled wait never passes what a timer holds, whatever timings.aiRetryWait is set to', async () => {
    const timerMax = 2 ** 31 - 1;
    const waits: number[] = [];
    const retried = retrier({ retries: 2, waitMs: 1_500_000_000, sleep: async (ms) => { waits.push(ms); } });
    await retried(async () => { throw fail(); }).catch((error) => noted(error, 'a failure this test lets happen'));
    expect(waits).toEqual([1_500_000_000, timerMax]);
    waits.length = 0;
    await retried(
      async () => {
        throw fail();
      },
      () => false,
      2,
    ).catch((error) => noted(error, 'a failure this test lets happen'));
    expect(waits.every((ms) => ms <= timerMax)).toBe(true);
  });

  it('the waits are capped, and a call that already had a try elsewhere has that many fewer here', async () => {
    const waits: number[] = []; const retried = retrier({ retries: 5, waitMs: 1000, sleep: async (ms) => { waits.push(ms); } }); let n = 0;
    await retried(async () => {
      n++;
      throw fail();
    }).catch((error) => noted(error, 'a failure this test lets happen'));
    expect(n).toBe(6);
    expect(waits).toEqual([1000, 2000, 4000, 4000, 4000]);
    n = 0;
    waits.length = 0;
    await retried(
      async () => {
        n++;
        throw fail();
      },
      undefined,
      1,
    ).catch((error) => noted(error, 'a failure this test lets happen'));
    expect(n).toBe(5);
    expect(waits).toEqual([1000, 2000, 4000, 4000, 4000]);                     // the first is its retry's wait
  });

  it('a call that succeeds after a retry gives its reply', async () => {
    const retried = retrier({ retries: 2, sleep: async () => {} });
    let n = 0;
    const failsOnce = async () => { if (++n % 2) throw fail(); return 'ok'; };
    for (let i = 0; i < 9; i++) expect(await retried(failsOnce)).toBe('ok');
    expect(n).toBe(9 * 2);
  });
});

describe('every AI feature gets it', () => {
  /** a checklist of deal size: 2,100 items across the layers */
  const big: Checklist = { broad: Array.from({ length: 1500 }, (_, i) => ({ id: `b${i}`, text: `Broad requirement number ${i} is met by the documents` })), product: Array.from({ length: 300 }, (_, i) => ({ id: `p${i}`, text: `Structure requirement ${i} holds` })), sector: Array.from({ length: 300 }, (_, i) => ({ id: `s${i}`, text: `Sector requirement ${i} holds` })) };
  const docs = { d1: [doc(1, 'Credit Agreement.pdf', { summary: 'Senior credit agreement.', keywords: ['lock-up'] }), doc(2, 'Term sheet.pdf', { summary: 'Term sheet.', keywords: ['margin'] })] };
  const reply = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });

  let expected: { gaps: unknown[]; written: unknown[] };
  beforeAll(async () => {
    const clean = setup((c) => (itemsIn(c).length ? reply(c) : {}), docs, { checklist: () => big, shared: new Mem(), installId: 'pc' }); await deal(clean.repo);
    const result = val(await clean.ai.firstPass('d1'));
    expect(result.unsettled).toEqual([]);
    expected = result;
    // every item really goes to the check agent; the standard model settles the spot check of the passes: a flat 5
    expect(clean.agentCalls.length).toBeGreaterThan(100);
    expect(clean.calls.flatMap((c) => itemsIn(c)).length).toBe(5);
  });

  it.each(['fails', 'empty'] as const)(
    'settles all 2,100 items and counts both tries when every first request %s',
    async (how) => {
      const seen = new Set<string>(); const usage: { calls: { calls: number }[] }[] = [];
      // each call fails or comes back empty the first time it is asked
      const flaky = () => { if (how === 'fails') throw fail(); return ''; };
      const stand = agentReads(docs); const agentTried = new Set<string>();
      // a turn is the run's (the first item it was asked about) and its number: a retry is a new conversation
      const firstItem = runState((c: Call) => /^([a-z]+\d+): /m.exec(c.prompt)?.[1]);
      const script = (c: Call) => {
        if (!itemsIn(c).length) return {};
        const key = c.model + c.prompt;
        if (seen.has(key)) return reply(c);
        seen.add(key);
        return flaky();
      };
      const s = setup(script, docs, {
        checklist: () => big,
        shared: new Mem(),
        installId: 'pc',
        usage: (e) => usage.push(e as never),
        // each turn fails or comes back empty the first time it is asked (runs go together, so by what it asks)
        agent: (c) => {
          const key = `${firstItem(c)} ${/This is turn (\d+)/.exec(c.prompt)?.[1]}`;
          if (agentTried.has(key)) return stand(c);
          agentTried.add(key);
          return flaky();
        },
      });
      await deal(s.repo);
      const r = val(await s.ai.firstPass('d1'));
      expect(r.unsettled).toEqual([]); expect({ gaps: r.gaps.length, written: r.written.length }).toEqual({ gaps: expected.gaps.length, written: expected.written.length });   // as if nothing had failed
      const asked = s.calls.filter((c) => itemsIn(c).length);
      expect(asked.length).toBe(seen.size * 2);                                   // each call asked twice: once failing, once answered
      // the same of the check agent's turns, taken in turn
      expect(s.agentCalls.length % 2).toBe(0);
      const counted = usage.flatMap((u) => u.calls).reduce((a, l) => a + l.calls, 0);
      expect(counted).toBeGreaterThanOrEqual(asked.length + s.agentCalls.length);
    },
  );

  it('a draft whose first reply is empty is asked again and drafted; one that fails every try says so, as it always has', async () => {
    let n = 0;
    const s = setup(
      (c) =>
        itemsIn(c).length
          ? {}
          : ++n === 1
            ? ''
            : {
                status: 'found',
                text: 'The lock-up ratio is 1.25x. [D1 p. 3]',
                sources: [{ doc: nth(c, 1), page: 3 }],
              },
      docs,
      {},
    );
    await deal(s.repo);
    const r = await s.ai.draft({ dealId: 'd1', questionId: 'q1', questionText: 'What is the lock-up ratio?' });
    expectOk(r);
    expect(n).toBeGreaterThanOrEqual(2);
    const down = setup((c) => { if (!itemsIn(c).length && !c.prompt.includes('Which')) throw fail(); return {}; }, docs, {});
    await deal(down.repo);
    const d = await down.ai.draft({ dealId: 'd1', questionId: 'q1', questionText: 'What is the lock-up ratio?' });
    expect(d.ok).toBe(false);
    // a failure is never blind: what the service said stays beside the short message
    expect(d).toMatchObject({ error: { kind: 'failed', cause: expect.stringContaining('said 500: internal') } });
  });

  it('a service that cannot be reached is not asked again here: the connectors and the checks wait for it', async () => {
    let n = 0; const s = setup((c) => { if (!itemsIn(c).length) return {}; n++; throw fail({ code: 'unreachable' }); }, docs, { checklist: () => ({ broad: big.broad.slice(0, 40), product: [], sector: [] }) });
    await deal(s.repo);
    const r = await s.ai.firstPass('d1'); expect(!r.ok && r.error.kind).toBe('unreachable');
    expect(n).toBeLessThanOrEqual(2);
  });
});
