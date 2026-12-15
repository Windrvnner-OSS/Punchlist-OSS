import { describe, expect, it } from 'vitest';
import { CallScope, inCallScope, runCalls } from '../../src/backend/agentCalls';
import { AgentRun } from '../../src/backend/agentRun';
import type { AgentKit, Run } from '../../src/backend/agentKit';
import { readAgentDocuments } from '../../src/backend/agentWorkbookRead';

const NAMES = ['A.pdf', 'B.pdf', 'C.pdf', 'D.pdf', 'E.pdf'];

/** a run over one deal whose documents have these names; `width` is how many a read may attach */
function runOver(width = 3): AgentRun {
  const recs = NAMES.map((name, i) => ({ docId: `d${i}`, name, pages: 1 }));
  const kit = { records: () => recs, where: (rec: { name: string }) => rec.name } as unknown as AgentKit;
  const progress: Run = { steps: [], t0: 0, stopped: false, toolStop: new AbortController() };
  const pages = { width, searchPage: 25, chars: 375_000, limit: 750_000 };
  return new AgentRun(kit, { deals: ['deal'] } as never, progress, pages);
}

const call = (tool: string, extra: Record<string, unknown> = {}) => ({ tool, ...extra });
const attached = (run: AgentRun) => run.whole.map(({ rec }) => rec.name);

describe('per-call run state (8.T5)', () => {
  it('throws when a tool refuses outside a tool call, so no shared flag can be used', () => {
    expect(() => runOver().refuse('no')).toThrow(/outside a tool call/);
  });

  it('keeps a refusal in its call\'s scope and gives it once', () => {
    const run = runOver();
    inCallScope(new CallScope(), () => {
      expect(run.takeRefused()).toBe(false);
      expect(run.refuse('no')).toBe('no');
      expect(run.takeRefused()).toBe(true);
      expect(run.takeRefused()).toBe(false);
    });
  });

  it('counts a refusal only for the call that made it when calls run together', async () => {
    const run = runOver();
    const results = await runCalls(run, [call('find'), call('search'), call('brief')], async (_c, at) => {
      await new Promise((resolve) => setTimeout(resolve, 3 - at));
      return at === 1 ? run.refuse('no') : `r${at}`;
    }, new Set());
    expect(results.map((r) => r.declined)).toEqual([false, true, false]);
  });

  it('gives each entry the rerun of its own call and its position in the turn', async () => {
    const run = runOver();
    const reruns = [0, 1].map((at) => () => void at);
    const results = await runCalls(run, [call('search'), call('folder')], async (_c, at) => {
      run.rerunResult = reruns[at];
      return `r${at}`;
    }, new Set());
    expect(results.map((r) => r.rerun)).toEqual(reruns);
    const entry = run.addToolResult('search {}', 'r1', false, { callAt: 1, rerun: results[1].rerun });
    expect([entry.callAt, entry.rerun]).toEqual([1, reruns[1]]);
  });

  it('sizes a result to the room its call was given, else half of what is left', () => {
    const run = runOver();
    const whole = run.room();
    const scope = new CallScope();
    scope.room = 1_000;
    expect(inCallScope(scope, () => run.room())).toBe(1_000);
    expect(inCallScope(new CallScope(), () => run.room())).toBe(whole);
  });
});

describe('reads within one turn (8.T7)', () => {
  const reads = (run: AgentRun, ...named: string[][]) => runCalls(
    run, named.map((docs) => call('read', { docs })), async (_c, at) => run.read(named[at], 3), new Set(['read']),
  );

  it('attaches the union up to width in call order and names the overflow of the second read', async () => {
    const run = runOver();
    const results = await reads(run, ['A.pdf', 'B.pdf'], ['C.pdf', 'D.pdf']);
    expect(attached(run)).toEqual(['A.pdf', 'B.pdf', 'C.pdf']);
    expect(results[0].text).not.toContain('Not attached');
    expect(results[1].text).toMatch(/Not attached: .*d3|Not attached: .*D\.pdf/);
    expect(results.map((r) => r.declined)).toEqual([false, false]);
  });

  it('starts every turn fresh: a single read replaces what an earlier turn attached', async () => {
    const run = runOver();
    await reads(run, ['A.pdf', 'B.pdf']);
    await reads(run, ['C.pdf']);
    expect(attached(run)).toEqual(['C.pdf']);
  });

  it('keeps the first read when a later read of the turn finds nothing, and refuses that read', async () => {
    const run = runOver();
    const results = await reads(run, ['A.pdf'], ['Missing.pdf']);
    expect(attached(run)).toEqual(['A.pdf']);
    expect(results.map((r) => r.declined)).toEqual([false, true]);
  });

  it('keeps the first read when a later read of the turn asks for a range of a file that is no workbook', async () => {
    const run = runOver();
    const results = await runCalls(run, [call('read'), call('read')], async (_c, at) => (at === 0
      ? run.read(['A.pdf'], 3)
      : readAgentDocuments(run, ['A.pdf'], 3, { sheet: 'S' })), new Set(['read']));
    expect(attached(run)).toEqual(['A.pdf']);
    expect(results[1].declined).toBe(true);
  });

  it('keeps every document right when the turn is confirmed or discarded', async () => {
    const confirmed = runOver();
    await reads(confirmed, ['A.pdf', 'B.pdf'], ['C.pdf']);
    confirmed.confirmRead(confirmed.whole.slice(0, 2));
    expect(confirmed.opened.map(({ rec }) => rec.name)).toEqual(['A.pdf', 'B.pdf']);
    const discarded = runOver();
    await reads(discarded, ['A.pdf'], ['B.pdf']);
    discarded.discardPendingReads();
    expect(discarded.opened).toEqual([]);
    expect(discarded.whole).toEqual([]);
  });
});
