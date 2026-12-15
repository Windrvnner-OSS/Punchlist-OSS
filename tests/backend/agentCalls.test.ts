import { afterEach, describe, expect, it, vi } from 'vitest';
import { NOT_USED, callsProblem, currentCall, runCalls, runTurn, turnOf } from '../../src/backend/agentCalls';
import { AgentRun } from '../../src/backend/agentRun';
import { STOPPED_TOOL } from '../../src/backend/agentStop';
import type { AgentKit, Run } from '../../src/backend/agentKit';
import { topLevelObjects } from '../../src/backend/lenient';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { deferred } from '../fixtures/deferred';

const setting = vi.hoisted(() => ({ atOnce: 4 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get modelAtOnce() { return setting.atOnce; } };
  return { ...actual, control: { ...actual.control, limits } };
});

function runOver(): AgentRun {
  const kit = { records: () => [], where: (rec: { name: string }) => rec.name } as unknown as AgentKit;
  const progress: Run = { steps: [], t0: 0, stopped: false, toolStop: new AbortController() };
  return new AgentRun(kit, { deals: ['deal'] } as never, progress, {
    width: 8, searchPage: 25, chars: 375_000, limit: 750_000,
  });
}

const call = (tool: string, extra: Record<string, unknown> = {}) => ({ tool, ...extra });
const nothingSerial = new Set<string>();

describe('turnOf reads a reply as calls and an answer', () => {
  it('reads a string tool as one call', () => {
    const reply = call('find', { query: 'x' });
    expect(turnOf(reply)).toMatchObject({ calls: [reply], answer: null });
  });

  it('reads a list as its calls in order, a member with no tool as the answer', () => {
    const answer = { text: 'done' };
    const reply = { tool: [call('find'), answer, call('read')] };
    expect(turnOf(reply)).toMatchObject({ calls: [call('find'), call('read')], answer });
  });

  it('gives each call\'s position in the reply and the answer\'s', () => {
    const reply = { tool: [call('find'), { text: 'done' }, call('read')] };
    expect(turnOf(reply)).toMatchObject({ positions: [0, 2], answerAt: 1 });
    expect(turnOf(call('find'))).toMatchObject({ positions: [0], answerAt: undefined });
  });

  it('reads a reply with no tool as the answer', () => {
    const reply = { text: 'done' };
    expect(turnOf(reply)).toMatchObject({ calls: [], answer: reply });
  });

  it('joins every call\'s notes in call order', () => {
    const reply = { tool: [call('find', { notes: 'one' }), call('read', { notes: 'two' })] };
    expect(turnOf(reply).notes).toBe('one two');
  });
});

describe('callsProblem names a bad shape', () => {
  const two = '{"tool": "find"}{"tool": "read"}';

  it('asks for a list when two objects with a tool are not in one', () => {
    const problem = callsProblem(two, { tool: 'find' });
    expect(problem).toBe('Send several tool calls as one JSON list: [{"tool": …}, {"tool": …}].');
  });

  it.each([
    ['a call then an answer', '{"tool": "find"}{"text": "done"}', { tool: 'find' }],
    ['an answer then a call', '{"text": "done"}{"tool": "find"}', { text: 'done' }],
  ])('asks for one list when %s sit loose in the reply', (_name, text, reply) => {
    const problem = callsProblem(text, reply);
    expect(problem).toBe('A tool call and other JSON sit loose in your reply: send them as one JSON list.');
  });

  it('asks for one answer when a list holds two', () => {
    const problem = callsProblem('[{"text":"a"},{"text":"b"}]', { tool: [{ text: 'a' }, { text: 'b' }] });
    expect(problem).toBe(
      'Your list holds more than one answer: give one answer, with no tool call, once you are done.');
  });

  it('accepts the same two calls in a list, and one call alone', () => {
    const list = '[{"tool": "find"}, {"tool": "read"}]';
    expect(callsProblem(list, { tool: [call('find'), call('read')] })).toBe(false);
    expect(callsProblem('{"tool": "find"}', call('find'))).toBe(false);
    expect(callsProblem('{"text": "x"}', { text: 'x' })).toBe(false);
  });

  it('names the member of a list that is not a tool call', () => {
    const problem = callsProblem('', { tool: [call('find'), 'read', call('x')] });
    expect(problem).toBe('Call 2 of your list is not a tool call: give each call as {"tool": …, …}.');
    expect(callsProblem('', { tool: [call('find'), { tool: 4 }] })).toMatch(/^Call 2 of your list/);
  });

  it('rejects an empty list', () => {
    expect(callsProblem('[]', { tool: [] })).toBe('Your list holds no tool call. Call a tool or answer.');
  });

  it('has nothing to say about a reply that could not be read', () => {
    expect(callsProblem('nothing', null)).toBe(false);
  });
});

it('topLevelObjects gives every top-level object of a text, parsed', () => {
  expect(topLevelObjects('a {"x": 1} b {"y": {"z": 2}} [{"w": 3}]')).toEqual([{ x: 1 }, { y: { z: 2 } }, { w: 3 }]);
  expect(topLevelObjects('no objects')).toEqual([]);
});

describe('runCalls (8.T9: results in call order whatever the finishing order)', () => {
  it('returns each result at its call\'s position when the last call finishes first', async () => {
    const gates = [deferred<void>(), deferred<void>(), deferred<void>()];
    const calls = [call('find'), call('search'), call('brief')];
    const running = runCalls(runOver(), calls, async (_call, at) => {
      if (at === 2) gates[0].resolve();
      if (at === 1) await gates[0].promise.then(() => gates[1].resolve());
      if (at === 0) await gates[1].promise;
      return `result ${at}`;
    }, nothingSerial);
    const results = await running;
    expect(results.map((r) => r.text)).toEqual(['result 0', 'result 1', 'result 2']);
    expect(results.map((r) => r.call)).toEqual(calls);
  });

  it('runs the one-at-a-time calls one after another in call order, as one part', async () => {
    const order: string[] = [];
    const calls = [call('read'), call('find'), call('folder'), call('read')];
    const results = await runCalls(runOver(), calls, async (c, at) => {
      order.push(`start ${at}`);
      await new Promise((resolve) => setTimeout(resolve, at === 0 ? 20 : 1));
      order.push(`end ${at}`);
      return String(c.tool);
    }, new Set(['read', 'folder']));
    const serial = order.filter((line) => /[023]$/.test(line));
    expect(serial).toEqual(['start 0', 'end 0', 'start 2', 'end 2', 'start 3', 'end 3']);
    expect(results.map((r) => r.text)).toEqual(['read', 'find', 'folder', 'read']);
  });

  it('gives each call its own scope, so one call\'s refusal is not charged to another', async () => {
    const results = await runCalls(runOver(), [call('find'), call('search'), call('brief')], async (_c, at) => {
      await new Promise((resolve) => setTimeout(resolve, 3 - at));
      if (at === 1) {
        currentCall()!.declined = true;
        currentCall()!.rerun = () => undefined;
      }
      return `r${at}`;
    }, nothingSerial);
    expect(results.map((r) => r.declined)).toEqual([false, true, false]);
    expect(results.map((r) => typeof r.rerun)).toEqual(['undefined', 'function', 'undefined']);
  });
});

describe('runCalls (8.T6: a call\'s own error is its result)', () => {
  afterEach(() => installErrorNotes(undefined));

  it('turns a plain error into that call\'s result, keeps the siblings\' results and notes the error', async () => {
    const notes: string[] = [];
    installErrorNotes(({ what, text }) => notes.push(`${what}: ${text}`));
    const failing = Object.assign(new Error('said 500: internal'), { provider: 'claude', model: 'standard-1' });
    const results = await runCalls(runOver(), [call('find'), call('search'), call('brief')], async (_c, at) => {
      if (at === 1) throw failing;
      return `r${at}`;
    }, nothingSerial);
    const failed = expect.stringMatching(/^The tool failed: .*said 500: internal/);
    expect(results.map((r) => r.text)).toEqual(['r0', failed, 'r2']);
    expect(results[1].text).toContain('claude');
    expect(results[1].text).toContain('standard-1');
    expect(results.map((r) => r.declined)).toEqual([false, true, false]);
    expect(results.map((r) => r.failed)).toEqual([false, true, false]);
    expect(notes.join('\n')).toMatch(/running a tool call: .*said 500: internal/);
  });

  it('ends the run on an unreachable error after the started siblings finish, starting no further call', async () => {
    setting.atOnce = 2;
    try {
      const gate = deferred<void>();
      const started: number[] = [];
      const unreachable = Object.assign(new Error('could not be reached'), { code: 'unreachable' });
      const running = runCalls(runOver(), [call('a'), call('b'), call('c'), call('d')], async (_c, at) => {
        started.push(at);
        if (at === 0) {
          await gate.promise;
          return 'finished late';
        }
        gate.resolve();
        throw unreachable;
      }, nothingSerial);
      await expect(running).rejects.toBe(unreachable);
      expect(started).toEqual([0, 1]);
    } finally {
      setting.atOnce = 4;
    }
  });

  it.each([[0, 1], [1, 0]])('notes each run-level error once, with its text, when calls %i then %i fail', async (
    first, second,
  ) => {
    const notes: string[] = [];
    installErrorNotes(({ text }) => notes.push(text));
    const gate = deferred<void>();
    const errors = ['one could not be reached', 'two could not be reached'].map(
      (message) => Object.assign(new Error(message), { code: 'unreachable' }),
    );
    const running = runCalls(runOver(), [call('a'), call('b')], async (_c, at) => {
      if (at === second) await gate.promise;
      if (at === first) gate.resolve();
      throw errors[at];
    }, nothingSerial);
    await expect(running).rejects.toBe(errors[0]);
    const later = notes.filter((text) => text.includes('two could not be reached'));
    expect(later).toHaveLength(1);
    expect(notes.filter((text) => text.startsWith('['))).toEqual([]);
  });

  it('gives a call that rejects with the stop\'s own reason the stopped text, not declined', async () => {
    const run = runOver();
    const reason = new Error(STOPPED_TOOL);
    const results = await runCalls(run, [call('find')], async () => {
      run.progress.toolStop.abort(reason);
      throw reason;
    }, nothingSerial);
    expect(results[0].text).toBe(STOPPED_TOOL);
    expect(results[0].declined).toBe(false);
  });

  it('starts no queued serial call after a sibling ends the run', async () => {
    const gate = deferred<void>();
    const started: number[] = [];
    const unreachable = Object.assign(new Error('could not be reached'), { code: 'unreachable' });
    const running = runCalls(runOver(), [call('read'), call('search'), call('read')], async (_c, at) => {
      started.push(at);
      if (at === 1) {
        gate.resolve();
        throw unreachable;
      }
      await gate.promise;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return `finished ${at}`;
    }, new Set(['read']));
    await expect(running).rejects.toBe(unreachable);
    expect(started).toEqual([0, 1]);
  });

  it('gives a call the person stopped the stopped text', async () => {
    const run = runOver();
    const results = await runCalls(run, [call('find')], async () => {
      run.progress.toolStop.abort();
      throw Object.assign(new Error('stopped'), { stopCut: true });
    }, nothingSerial);
    expect(results[0].text).toBe(STOPPED_TOOL);
  });
});

describe('runCalls settles the finished calls before it throws', () => {
  it('hands the started siblings\' results to settle, in call order, before a run-level error', async () => {
    const gate = deferred<void>();
    const unreachable = Object.assign(new Error('could not be reached'), { code: 'unreachable' });
    const settled: string[][] = [];
    const running = runCalls(runOver(), [call('a'), call('b'), call('c')], async (_c, at) => {
      if (at === 2) {
        gate.resolve();
        throw unreachable;
      }
      await gate.promise;
      return `finished ${at}`;
    }, nothingSerial, (done) => settled.push(done.map((r) => r.text)));
    await expect(running).rejects.toBe(unreachable);
    expect(settled).toEqual([['finished 0', 'finished 1']]);
  });

  it('hands every result to settle when the turn goes through', async () => {
    const settled: number[][] = [];
    await runCalls(runOver(), [call('a'), call('b')], async () => 'x', nothingSerial,
      (done) => settled.push(done.map((r) => r.at)));
    expect(settled).toEqual([[0, 1]]);
  });
});

describe('runCalls splits the room among the turn\'s folder calls (#480)', () => {
  it('gives each of several folder calls an equal share of what one result may add', async () => {
    const run = runOver();
    const whole = run.room();
    const shares: (number | undefined)[] = [];
    await runCalls(run, [call('folder'), call('find'), call('folder')], async () => {
      shares.push(currentCall()?.room);
      return 'x';
    }, new Set(['folder']));
    expect(shares).toEqual([whole / 2, undefined, whole / 2]);
  });

  it('leaves a single folder call the whole room', async () => {
    const run = runOver();
    await runCalls(run, [call('folder')], async () => {
      expect(currentCall()?.room).toBeUndefined();
      return 'x';
    }, new Set(['folder']));
  });
});

describe('runTurn gives the calls and an answer beside them their results in the reply\'s order', () => {
  it('runs the calls and gives the answer\'s position the Not used text', async () => {
    const reply = { tool: [call('find'), { text: 'done' }, call('read')] };
    const settled: { tool: string; text: string; at: number }[][] = [];
    await runTurn(runOver(), turnOf(reply), async (tool) => `${tool} found`, nothingSerial,
      (items) => settled.push(items.map(({ tool, text, at }) => ({ tool, text, at }))));
    expect(settled).toEqual([[
      { tool: 'find', text: 'find found', at: 0 },
      { tool: 'answer', text: NOT_USED, at: 1 },
      { tool: 'read', text: 'read found', at: 2 },
    ]]);
  });
});
