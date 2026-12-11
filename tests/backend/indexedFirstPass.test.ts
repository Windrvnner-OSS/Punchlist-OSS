// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { tmp } from './docsKit';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { IndexedFirstPass } from '../../src/backend/indexedFirstPass';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { currentStopSignal, withStopSignal } from '../../src/backend/signInToken';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

/** A local folder that keeps its files in memory. */
function memoryFolder(files: Record<string, string> = {}) {
  return {
    read: (name: string) => files[name] ?? null,
    write: (name: string, text: string) => { files[name] = text; },
  };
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

it.each(['["deal-0",', '["deal-0",42]', '{"deal-0":true}'])(
  'keeps damaged owed data before writing a new queue (%s)',
  (damaged) => {
    const root = tmp();
    const local = nodeFolder(root);
    local.write('owed.json', damaged);
    const notes: ErrorNote[] = [];
    installErrorNotes((note) => notes.push(note));
    const pass = new IndexedFirstPass(local, () => fakeAi([]), () => undefined);
    try {
      pass.start();
      const ids = Array.from({ length: 500 }, (_, index) => `neighbour-${index}`);
      for (const id of ids) pass.indexed(id, { forCheck: true });
      expect(JSON.parse(local.read('owed.json')!)).toEqual(ids);
      const copies = fs.readdirSync(root).filter((name) => name.startsWith('owed.json.damaged-'));
      expect(copies).toHaveLength(1);
      expect(fs.readFileSync(path.join(root, copies[0]), 'utf8')).toBe(damaged);
      expect(notes).toEqual([expect.objectContaining({
        text: expect.stringMatching(/owed\.json\.damaged-.*(?:Unexpected end of JSON input|array of deal IDs)/),
      })]);
    } finally {
      pass.close();
      installErrorNotes(undefined);
    }
  },
);

it.each(['recovery', 'check handoff'])('recovers an unsettled owed pass after %s', async (route) => {
  const local = nodeFolder(tmp());
  const dealIds = Array.from({ length: 500 }, (_, index) => `deal-${index}`);
  const entered = gate();
  const settled = gate();
  const ai = {
    checkAll: async (_input: { dealId: string }) => { return undefined; },
    firstPass: async () => {
      entered.open();
      await settled.promise;
    },
    settled: async () => undefined,
  };
  if (route === 'recovery') local.write('owed.json', JSON.stringify(dealIds));
  const pass = new IndexedFirstPass(local, () => ai as never, () => undefined);
  try {
    pass.start();
    if (route === 'check handoff') {
      for (const id of dealIds) pass.indexed(id, { forCheck: true });
      await ai.checkAll({ dealId: dealIds[0] });
    }
    await entered.promise;
    // Snapshot at host stop, before any in-flight pass can clear the debt.
    pass.close();
    const onDisk = JSON.parse(local.read('owed.json')!);
    expect(onDisk).toHaveLength(dealIds.length);
    expect(new Set(onDisk)).toEqual(new Set(dealIds));
    const replayed: string[] = [];
    const restarted = new IndexedFirstPass(local, () => fakeAi(replayed), () => undefined);
    restarted.start();
    await restarted.idle();
    expect(new Set(replayed)).toEqual(new Set(dealIds.map((id) => `pass ${id}`)));
    expect(replayed).toHaveLength(dealIds.length);
    expect(local.read('owed.json')).toBe('[]');
  } finally {
    pass.close();
    settled.open();
    await pass.idle();
  }
});

it('replays an owed pass that returned without doing its work during host shutdown', async () => {
  const local = nodeFolder(tmp());
  local.write('owed.json', JSON.stringify(['deal']));
  const stop = new AbortController();
  const ai = {
    checkAll: async () => undefined,
    firstPass: async () => {
      stop.abort(new Error('Host stopping'));
      return { ok: false, error: { kind: 'failed', message: 'The host is closing' } };
    },
    settled: async () => undefined,
  };
  const closing = new IndexedFirstPass(local, () => ai as never, () => undefined, undefined, stop.signal);
  closing.start();
  await closing.idle();
  const calls: string[] = [];
  const restarted = new IndexedFirstPass(local, () => fakeAi(calls), () => undefined);
  restarted.start();
  await restarted.idle();
  expect(calls).toEqual(['pass deal']);
  expect(local.read('owed.json')).toBe('[]');
});

it.each(['read', 'move'] as const)('leaves owed data intact when startup cannot %s it', (operation) => {
  const local = nodeFolder(tmp());
  const saved = operation === 'read' ? '["neighbour"]' : '["neighbour",';
  local.write('owed.json', saved);
  const denied = () => { throw Object.assign(new Error('Access denied'), { code: 'EACCES' }); };
  const restricted = { ...local, [operation === 'read' ? 'readBytes' : 'move']: denied };
  const pass = new IndexedFirstPass(restricted, () => fakeAi([]), () => undefined);
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    pass.start();
    pass.indexed('new-deal', { forCheck: true });
    expect(local.read('owed.json')).toBe(saved);
    expect(notes).toHaveLength(2);
    expect(notes[0].text).toContain('Access denied');
    expect(notes[1].text).toContain('Access denied');
  } finally {
    pass.close();
    installErrorNotes(undefined);
  }
});

it('keeps a newer interrupted debt when an older pass for the same deal finishes', async () => {
  const local = nodeFolder(tmp());
  local.write('owed.json', JSON.stringify(['deal']));
  const stop = new AbortController();
  const olderStarted = gate();
  const olderFinishes = gate();
  const newerStarted = gate();
  const newerFinishes = gate();
  let calls = 0;
  const ai = {
    checkAll: async (_input: { dealId: string }) => { return undefined; },
    firstPass: async () => {
      if (++calls === 1) {
        olderStarted.open();
        await olderFinishes.promise;
        return { ok: true };
      }
      newerStarted.open();
      await newerFinishes.promise;
      return { ok: false };
    },
    settled: async () => undefined,
  };
  const pass = new IndexedFirstPass(local, () => ai as never, () => undefined, undefined, stop.signal);
  pass.start();
  await olderStarted.promise;
  pass.indexed('deal', { forCheck: true });
  await ai.checkAll({ dealId: 'deal' });
  await newerStarted.promise;
  stop.abort(new Error('Host stopping'));
  newerFinishes.open();
  olderFinishes.open();
  await pass.idle();
  expect(JSON.parse(local.read('owed.json')!)).toEqual(['deal']);
});
