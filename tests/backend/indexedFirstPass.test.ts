// @vitest-environment node
import { expect, it } from 'vitest';
import { IndexedFirstPass } from '../../src/backend/indexedFirstPass';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { currentStopSignal, withStopSignal } from '../../src/backend/signInToken';

/** A local folder that keeps its files in memory. */
function memoryFolder(files: Record<string, string> = {}) {
  return { read: (name: string) => files[name], write: (name: string, text: string) => { files[name] = text; } };
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

/** A fake backend AI that records the order of calls. */
function fakeAi(calls: string[]) {
  return {
    checkAll: async (input: { dealId: string }) => { calls.push(`check ${input.dealId}`); return undefined; },
    firstPass: async (dealId: string) => { calls.push(`pass ${dealId}`); return undefined; },
    settled: async () => undefined,
  } as never;
}

it('holds a foreground check until the deal\'s key-information lookup ends (#1739)', async () => {
  const calls: string[] = [];
  const lookup = gate();
  const ai = fakeAi(calls) as { checkAll: (input: { dealId: string }) => Promise<unknown> };
  const pass = new IndexedFirstPass(memoryFolder(), () => ai as never, () => lookup.promise.then(() => {
    calls.push('lookup ended');
  }));
  pass.start();
  pass.indexed('d1', { forCheck: true });
  const checking = ai.checkAll({ dealId: 'd1' });
  await Promise.resolve();
  expect(calls).toEqual([]);
  lookup.open();
  await checking;
  await pass.idle();
  expect(calls).toEqual(['lookup ended', 'check d1', 'pass d1']);
  pass.close();
});

it('gates a first pass recovered from the last host on the lookup too (#1739)', async () => {
  const calls: string[] = [];
  const lookup = gate();
  const owed = memoryFolder({ 'owed.json': JSON.stringify(['d1']) });
  let handoff: (dealId: string) => Promise<unknown> | undefined = () => undefined;
  const pass = new IndexedFirstPass(owed, () => fakeAi(calls), (dealId) => handoff(dealId));
  pass.start();
  // the host installs its handoff right after composing the backend
  handoff = () => lookup.promise.then(() => { calls.push('lookup ended'); });
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toEqual([]);
  lookup.open();
  await pass.idle();
  expect(calls).toEqual(['lookup ended', 'pass d1']);
  pass.close();
});

it('holds a foreground check for a lookup running with no first pass owed (#1739)', async () => {
  const calls: string[] = [];
  const lookup = gate();
  const ai = fakeAi(calls) as { checkAll: (input: { dealId: string }) => Promise<unknown> };
  const ended = () => lookup.promise.then(() => { calls.push('lookup ended'); });
  const pass = new IndexedFirstPass(memoryFolder(), () => ai as never, () => { throw new Error('not asked'); }, ended);
  pass.start();
  const checking = ai.checkAll({ dealId: 'd1' });
  await Promise.resolve();
  expect(calls).toEqual([]);
  lookup.open();
  await checking;
  expect(calls).toEqual(['lookup ended', 'check d1']);
  pass.close();
});

it('runs a first pass a stopped check owed with no stop scope (#2009)', async () => {
  const seen: unknown[] = [];
  const ai = {
    checkAll: async () => undefined,
    firstPass: async () => {
      seen.push(currentStopSignal());
      return undefined;
    },
    settled: async () => undefined,
  } as never;
  const pass = new IndexedFirstPass(memoryFolder(), () => ai, () => undefined);
  const caller = new AbortController();
  caller.abort(new Error('The connection closed'));
  withStopSignal(caller.signal, () => pass.indexed('d1'));
  await pass.idle();
  expect(seen).toEqual([undefined]);
  pass.close();
});

it('ends a check stopped while it waits for a running lookup, and leaves the lookup running (#2009)', async () => {
  const calls: string[] = [];
  const lookup = gate();
  const ai = fakeAi(calls) as { checkAll: (input: { dealId: string }) => Promise<unknown> };
  const ended = () => lookup.promise.then(() => { calls.push('lookup ended'); });
  const pass = new IndexedFirstPass(memoryFolder(), () => ai as never, () => undefined, ended);
  pass.start();
  const caller = new AbortController();
  const checking = withStopSignal(caller.signal, () => ai.checkAll({ dealId: 'd1' }));
  await Promise.resolve();
  caller.abort(new Error('The connection closed'));
  expect(await checking).toMatchObject({ ok: false, error: { reason: 'stopped', message: 'The connection closed' } });
  expect(calls).toEqual([]);
  lookup.open();
  await lookup.promise;
  await Promise.resolve();
  expect(calls).toEqual(['lookup ended']);
  pass.close();
});

it('ends a check stopped while it waits for its owed lookup, and still runs the first pass (#2009)', async () => {
  const calls: string[] = [];
  const lookup = gate();
  const ai = fakeAi(calls) as { checkAll: (input: { dealId: string }) => Promise<unknown> };
  const pass = new IndexedFirstPass(memoryFolder(), () => ai as never, () => lookup.promise.then(() => {
    calls.push('lookup ended');
  }));
  pass.start();
  pass.indexed('d1', { forCheck: true });
  const caller = new AbortController();
  const checking = withStopSignal(caller.signal, () => ai.checkAll({ dealId: 'd1' }));
  await Promise.resolve();
  caller.abort(new Error('The connection closed'));
  expect(await checking).toMatchObject({ ok: false, error: { reason: 'stopped' } });
  expect(calls).toEqual([]);
  lookup.open();
  await pass.idle();
  expect(calls).toEqual(['lookup ended', 'pass d1']);
  pass.close();
});

it('records a rejected background first pass without leaving a rejected derived promise (#1216)', async () => {
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const ai = {
      checkAll: async () => { throw new Error('Unexpected check'); },
      firstPass: async () => { throw new Error('First pass rejected'); },
      settled: async () => undefined,
    };
    const pass = new IndexedFirstPass(memoryFolder(), () => ai, () => undefined);
    pass.indexed('d1');
    await pass.idle();
    expect(notes).toEqual([expect.objectContaining({ text: 'First pass rejected' })]);
  } finally {
    installErrorNotes(undefined);
  }
});
