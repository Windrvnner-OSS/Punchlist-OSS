// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { withStopSignal } from '../../src/backend/signInToken';
import * as stopped from '../../src/backend/stopped';
import * as stopErrors from '../../src/backend/stopCut';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { MemoryFailures } from '../adapters/failures';
import { item } from './checkWritesKit';
import { pendingReadback } from './pendingReadback';
import { checkLines, deal, doc, itemsIn, Mem, setup, val } from './reviewKit';

it.each(['host stop', 'command abort'])('%s ends a pending claim without marking it failed', async (exit) => {
  const shared = new Mem();
  const local = new Mem();
  const gate = pendingReadback(shared, '"claim":');
  const stop = new AbortController();
  const failures = new MemoryFailures();
  const { ai, repo, calls, agentCalls } = setup(
    (call) => ({ items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'gap' })) }),
    { d1: [doc(1, 'Financial Model.pdf')] },
    {
      shared, local, failures, stopping: exit === 'host stop' ? stop.signal : undefined, timing: { watch: 10 },
      checklist: () => ({ broad: [item], product: [], sector: [] }), flags: () => 'gap',
    },
  );
  await deal(repo);
  const reason = new Error(exit);
  const cut = stopErrors.stopCut(undefined, reason);
  const makeCut = vi.spyOn(stopErrors, 'stopCut').mockReturnValue(cut);
  const recognize = vi.spyOn(stopped, 'isStopCut');
  const notes = vi.fn();
  installErrorNotes(notes);
  const work = withStopSignal(exit === 'command abort' ? stop.signal : undefined, () => ai.firstPass('d1'));
  try {
    await vi.waitFor(() => expect(gate.names).toHaveLength(1));
    stop.abort(reason);
    const notEnded = new Promise<undefined>((done) => setTimeout(done, 150));
    const result = await Promise.race([work, notEnded]);
    expect(result).toMatchObject({ ok: false });
    if (exit === 'command abort') {
      const id = val(await ai.checked!('d1')).delivery?.saves[0].id;
      expect(result).toMatchObject({ ok: false, error: {
        reason: 'saveNotConfirmed', saveId: id, cause: expect.stringContaining('Exact readback not yet visible'),
      } });
    } else {
      expect(recognize.mock.calls.some(([error]) => error === cut && stopErrors.isStopCut(error))).toBe(true);
    }
    expect(notes).not.toHaveBeenCalled();
    expect(failures.lines).toEqual([]);
    expect(calls.length + agentCalls.length).toBe(0);
    expect(gate.names).toHaveLength(1);
    expect(local.list().some((name) => name.startsWith('pending-save-'))).toBe(true);
  } finally {
    gate.reveal();
    await work;
    await ai.close();
    makeCut.mockRestore();
    recognize.mockRestore();
    installErrorNotes(undefined);
  }
  expect(checkLines(shared).filter((row) => 'claim' in row)).toHaveLength(1);
  expect(calls.length + agentCalls.length).toBe(0);
});

it('ends the guarded item continuation when the PC sleeps during pending readback', async () => {
  const shared = new Mem();
  const local = new Mem();
  const failures = new MemoryFailures();
  const gate = pendingReadback(shared, '"looked":');
  let now = Date.parse('2026-11-10T09:00:00Z');
  const { ai, repo } = setup(
    (call) => ({ items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'gap' })) }),
    { d1: [doc(1, 'Financial Model.pdf')] },
    {
      shared, local, failures, now: () => now, timing: { watch: 1000, renew: 10000, lapse: 1000 },
      checklist: () => ({ broad: [item], product: [], sector: [] }), flags: () => 'gap',
    },
  );
  await deal(repo);
  const work = ai.firstPass('d1');
  let result: Awaited<typeof work> | undefined;
  void work.then((value) => { result = value; });
  try {
    await vi.waitFor(() => expect(gate.names).toHaveLength(1));
    const id = val(await ai.checked!('d1')).delivery?.saves[0].id;
    now += 2000;
    await vi.waitFor(() => expect(result).toMatchObject({
      ok: false, error: {
        reason: 'saveNotConfirmed', saveId: id, cause: expect.stringContaining('Exact readback not yet visible'),
      },
    }), { timeout: 850 });
    expect(failures.lines).toEqual([]);
    expect(val(await ai.checked!('d1')).at).toBeNull();
  } finally {
    gate.reveal();
    await work;
    await ai.close();
  }
  expect(checkLines(shared).filter((row) => row.looked)).toHaveLength(1);
  expect(checkLines(shared).some((row) => row.done || row.item)).toBe(false);
});
