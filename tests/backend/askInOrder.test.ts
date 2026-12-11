// @vitest-environment node
/** Parts asked together up to the gate's limit and placed one at a time, in order (parallel checks, #1996). */
import { deferred } from '../fixtures/deferred';
import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it } from 'vitest';
import { askInOrder } from '../../src/backend/askInOrder';
import { createGate } from '../../src/backend/modelGate';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { auditScale } from '../fixtures/auditScale';
import { withStopSignal } from '../../src/backend/signInToken';

/** a part's ask the test finishes by hand */
function hand() {
  let finish!: (value: string) => void;
  let fail!: (error: unknown) => void;
  const done = new Promise<string>((resolve, reject) => { finish = resolve; fail = reject; });
  return { done, finish, fail };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('askInOrder', () => {
  it('asks at most the limit at once and places in order whichever finishes first', async () => {
    const gate = createGate({ max: () => 4 });
    const parts = Array.from({ length: 10 }, (_v, i) => i);
    let running = 0;
    let peak = 0;
    const placed: number[] = [];
    await askInOrder(parts, async (part) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 20 - part * 2));
      running--;
      return `r${part}`;
    }, async (part, result) => { placed.push(part); expect(result).toBe(`r${part}`); }, gate);
    expect(peak).toBe(4);
    expect(placed).toEqual(parts);
  });

  it('places one part at a time', async () => {
    const gate = createGate({ max: () => 4 });
    let placing = 0;
    let peak = 0;
    await askInOrder([1, 2, 3, 4, 5, 6], async (part) => part, async () => {
      placing++;
      peak = Math.max(peak, placing);
      await tick();
      placing--;
    }, gate);
    expect(peak).toBe(1);
  });

  it('asks one at a time when the limit is one', async () => {
    const gate = createGate({ max: () => 1 });
    let running = 0;
    let peak = 0;
    await askInOrder([1, 2, 3, 4], async () => {
      running++;
      peak = Math.max(peak, running);
      await tick();
      running--;
      return 'x';
    }, async () => undefined, gate);
    expect(peak).toBe(1);
  });

  it('runs each ask in the caller\'s own context', async () => {
    const gate = createGate({ max: () => 2 });
    const store = new AsyncLocalStorage<string>();
    const seen: (string | undefined)[] = [];
    await Promise.all(['deal-a', 'deal-b'].map((deal) => store.run(deal, () => askInOrder([1, 2, 3], async () => {
      await tick();
      seen.push(store.getStore());
      return deal;
    }, async () => undefined, gate))));
    expect(seen.filter((s) => s === 'deal-a')).toHaveLength(3);
    expect(seen.filter((s) => s === 'deal-b')).toHaveLength(3);
  });

  it('at a limit of one asks and places alternately, as parts handled one at a time', async () => {
    const gate = createGate({ max: () => 1 });
    const steps: string[] = [];
    await askInOrder([0, 1, 2], async (part) => { steps.push(`ask${part}`); return part; },
      async (part) => { steps.push(`place${part}`); }, gate);
    expect(steps).toEqual(['ask0', 'place0', 'ask1', 'place1', 'ask2', 'place2']);
  });

  it('waits for asks still out before throwing a failure, and gives every permit back', async () => {
    const gate = createGate({ max: () => 2 });
    const slow = hand();
    let slowEnded = false;
    const run = askInOrder([0, 1], async (part) => {
      if (part === 0) throw new Error('boom');
      const value = await slow.done;
      slowEnded = true;
      return value;
    }, async () => {}, gate);
    const outcome = run.then(() => 'resolved', (error: Error) => error.message);
    await tick();
    await tick();
    expect(slowEnded).toBe(false);
    let settledEarly = false;
    void outcome.then(() => { settledEarly = true; });
    await tick();
    expect(settledEarly).toBe(false);
    slow.finish('late');
    expect(await outcome).toBe('boom');
    expect(slowEnded).toBe(true);
    const again = await gate.acquire();
    const other = await gate.acquire();
    again(true);
    other(true);
  });

  it('with the first alone, asks the first part before any other begins, then the rest together', async () => {
    const gate = createGate({ max: () => 4 });
    const begun: number[] = [];
    let firstEnded = false;
    let beforeFirstEnded = 0;
    await askInOrder([0, 1, 2, 3, 4, 5], async (part) => {
      begun.push(part);
      if (part === 0) {
        await tick();
        firstEnded = true;
      } else if (!firstEnded) beforeFirstEnded++;
      return part;
    }, async () => {}, gate, true);
    expect(beforeFirstEnded).toBe(0);
    expect(begun).toHaveLength(6);
  });

  it('with the first alone, a failed first part starts no other', async () => {
    const gate = createGate({ max: () => 4 });
    const begun: number[] = [];
    const run = askInOrder([0, 1, 2], async (part) => {
      begun.push(part);
      throw new Error('first');
    }, async () => {}, gate, true);
    await expect(run).rejects.toThrow('first');
    expect(begun).toEqual([0]);
  });

  it('does not deadlock when the gate shrinks while placing fails with parts still waiting', async () => {
    const gate = createGate({ max: () => 4 });
    const run = askInOrder([0, 1, 2, 3, 4], async (part) => part, async (part) => {
      if (part !== 0) return;
      gate.throttled(0);
      throw new Error('place');
    }, gate, true);
    const outcome = await Promise.race([
      run.then(() => 'resolved', (error: Error) => error.message),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    expect(outcome).toBe('place');
  });

  it('keeps a later failure when 2,400 ordered asks fail in reverse order', async () => {
    const gate = createGate({ max: () => 4 });
    const parts = auditScale((index) => index);
    const first = hand();
    const second = hand();
    const slow = hand();
    const started = deferred<void>();
    const asked: number[] = [];
    const placed: number[] = [];
    const notes: ErrorNote[] = [];
    const primary = new Error('first failure');
    installErrorNotes((note) => notes.push(note));
    try {
      const run = askInOrder(parts, async (part) => {
        asked.push(part);
        if (part === 1199) return first.done;
        if (part === 1200) return second.done;
        if (part === 1201) return slow.done;
        if (part === 1202) started.resolve();
        return String(part);
      }, async (part) => {
        placed.push(part);
      }, gate);
      const finished = run.then(() => 'ok', (error: unknown) => error);
      await started.promise;
      second.fail(new Error('second failure', { cause: new Error('Provider: β\ntry later') }));
      first.fail(primary);
      let ended = false;
      void finished.then(() => { ended = true; });
      await tick();
      expect(ended).toBe(false);
      slow.finish('not placed');
      expect(await finished).toBe(primary);
      expect(placed).toEqual(parts.slice(0, 1199));
      expect(asked).toEqual(parts.slice(0, 1203));
      expect(notes.map((note) => note.text)).toEqual(['second failure: Provider: β\ntry later']);
    } finally {
      installErrorNotes(undefined);
    }
  });

  it('does not note a Stop cut from a secondary ask', async () => {
    const gate = createGate({ max: () => 2 });
    const asks = [hand(), hand()];
    const started = deferred<void>();
    const notes: ErrorNote[] = [];
    const primary = new Error('first ask failed');
    installErrorNotes((note) => notes.push(note));
    try {
      const run = askInOrder([0, 1], (part) => {
        if (part === 1) started.resolve();
        return asks[part].done;
      }, async () => {}, gate);
      const outcome = expect(run).rejects.toBe(primary);
      await started.promise;
      asks[0].fail(primary);
      asks[1].fail(Object.assign(new Error('second ask stopped'), { stopCut: true }));
      await outcome;
      expect(notes).toEqual([]);
    } finally {
      installErrorNotes(undefined);
    }
  });

  it('places nothing after a failed part, as asking one at a time would not have asked them', async () => {
    const gate = createGate({ max: () => 3 });
    const asks = Array.from({ length: 3 }, hand);
    const placed: number[] = [];
    const run = askInOrder([0, 1, 2], (part) => asks[part].done, async (part) => { placed.push(part); }, gate);
    const outcome = run.then(() => 'ok', (e) => (e as Error).message);
    await tick();
    asks[2].finish('c');
    asks[1].finish('b');
    asks[0].fail(new Error('unreachable'));
    expect(await outcome).toBe('unreachable');
    expect(placed).toEqual([]);
  });

  it('stops starting asks when placing throws, throws that error, and leaves no rejection unhandled', async () => {
    const gate = createGate({ max: () => 1 });
    const started: number[] = [];
    const stale = new Error('stale');
    await expect(askInOrder([0, 1, 2, 3], async (part) => { started.push(part); return part; }, async (part) => {
      if (part === 0) throw stale;
    }, gate)).rejects.toBe(stale);
    await tick();
    expect(started.length).toBeLessThan(4);
  });

  it('ends at once with the stop\'s cut when its request stops while its parts wait for a permit (#2009)', async () => {
    const gate = createGate({ max: () => 1 });
    const hold = await gate.acquire();
    const stop = new AbortController();
    const asked: number[] = [];
    const run = withStopSignal(stop.signal, () => askInOrder([0, 1], async (part) => {
      asked.push(part);
      return 'found';
    }, async () => {}, gate));
    const outcome = run.then(() => 'resolved', (error: { stopCut?: boolean }) => error.stopCut);
    await tick();
    stop.abort(new Error('stop host'));
    expect(await outcome).toBe(true);
    expect(asked).toEqual([]);
    hold(true);
    const again = await gate.acquire();
    again(true);
  });

  it('with the first alone, ends at once when stopped while the first part waits for a permit (#2009)', async () => {
    const gate = createGate({ max: () => 1 });
    const hold = await gate.acquire();
    const stop = new AbortController();
    const run = withStopSignal(stop.signal, () => askInOrder([0, 1], async () => 'found', async () => {}, gate, true));
    const outcome = run.then(() => 'resolved', (error: { stopCut?: boolean }) => error.stopCut);
    await tick();
    stop.abort(new Error('stop host'));
    expect(await outcome).toBe(true);
    hold(true);
  });
});
