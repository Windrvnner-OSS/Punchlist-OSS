// The key-information lookup runs only when a person asks for it; indexing never starts it.
import { expect, it, vi } from 'vitest';
import { LookUpKeyInformation } from '../../src/app/actions/lookUpKeyInformation';
import { CreateDeal } from '../../src/app/commands/deals';
import { Undo } from '../../src/app/commands/undo';
import { watchIndexing } from '../../src/app/indexing';
import { fail, ok } from '../../src/domain/result';
import type { KeyInformationResult } from '../../src/ports';
import { make } from './dealKit';
import { gate } from '../fixtures/gate';

const folder = { path: 'C:/Deals/Proseware', label: 'Data room', files: 120, size: '1 MB' };
const indexed = { ...folder, indexed: 120, reviewed: 0 };
const progress = { folders: [indexed], log: [], done: true };
const party = { role: 'Target', name: 'Proseware', sources: [
  { docId: 'doc_0', doc: 'Sale agreement.pdf', loc: 'p. 1' },
] };

function services() {
  const keyInformation = vi.fn(async () => ok({ sent: 1, parties: [party], changes: [], notes: [] }));
  const list = async () => ok(Array.from({ length: 120 }, (_, index) => ({
    docId: `doc_${index}`, name: `Room document ${index}.pdf`, folder: '', pages: 1,
  })));
  const docs = { list, poll: async () => ok(progress), freshen: async () => ok('running' as const) };
  return { ai: { keyInformation }, docs, keyInformation };
}

async function deal(made: ReturnType<typeof make>) {
  await made.store.boot();
  const created = await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [folder] });
  if (!created.ok || !created.value.created?.id) throw new Error('Could not create deal');
  return created.value.created.id;
}

async function lookUpTarget(made: ReturnType<typeof make>, dealId: string) {
  await vi.waitFor(() => expect(made.store.get().deals[dealId].target).toBe('Proseware'));
}

it('does not look up key information when local indexing finishes', async () => {
  const hooks = services();
  const made = make(hooks);
  const dealId = await deal(made);
  await watchIndexing(made.store, dealId);
  expect(made.store.get().deals[dealId].stage).toBe('ready');
  await made.store.quiesce();
  expect(hooks.keyInformation).not.toHaveBeenCalled();
  expect(made.store.get().deals[dealId].target).toBeFalsy();
});

it('looks up key information when asked, after a failed lookup', async () => {
  const hooks = services();
  const keyInformation = vi.fn()
    .mockResolvedValueOnce(fail({ kind: 'failed', reason: 'keyDisabled', message: 'Lookup unavailable' }))
    .mockImplementation(hooks.keyInformation);
  const made = make({ ...hooks, ai: { keyInformation } });
  const dealId = await deal(made);
  expect(await LookUpKeyInformation.run(made.store, { dealId })).toMatchObject({ ok: false });
  expect(made.store.get().deals[dealId].keyInfoError).toBe('Lookup unavailable');
  expect(await LookUpKeyInformation.run(made.store, { dealId })).toMatchObject({ ok: true });
  await lookUpTarget(made, dealId);
  expect(made.store.get().deals[dealId].keyInfoError).toBe('');
});

it('saves writes acknowledged by a failed lookup with one Undo and the original diagnostic', async () => {
  const hooks = services();
  const memory = [{ topic: 'Price', text: '£5 million' }, { topic: 'Conditions', text: 'Regulatory approval' }];
  const cause = 'claude (standard): The turn limit was reached during a memory call.';
  const keyInformation = async () => fail<KeyInformationResult>({
    kind: 'failed', message: 'The documents could not be read', cause, agentMemory: { memory },
  });
  const made = make({ ...hooks, ai: { keyInformation } });
  const dealId = await deal(made);

  const result = await LookUpKeyInformation.run(made.store, { dealId });

  expect(result).toMatchObject({
    ok: false, error: {
      message: 'The documents could not be read',
      cause,
      memoryNote: { memoryTopics: ['Price', 'Conditions'], undoOpId: expect.any(String) },
    },
  });
  expect(made.store.get().deals[dealId].memory).toEqual(memory);
  const opId = result.ok ? undefined : result.error.memoryNote?.undoOpId;
  expect(await made.store.dispatch(Undo, { opId })).toMatchObject({ ok: true });
  expect(made.store.get().deals[dealId].memory).toEqual([]);
});

it.each([true, false])('keeps a stopped lookup due and reports why it stopped (memory: %s)', async (hasMemory) => {
  const stopping = new AbortController();
  const cause = 'claude (standard): The request was aborted';
  const memory = [{ topic: 'Price', text: '£5 million' }, { topic: 'Conditions', text: 'Regulatory approval' }];
  const keyInformation = async () => {
    stopping.abort(new Error('The host is stopping'));
    return fail<KeyInformationResult>({
      kind: 'unreachable',
      reason: 'stopped',
      message: 'Could not reach the model',
      cause,
      ...(hasMemory ? { agentMemory: { memory } } : {}),
    });
  };
  const made = make({ ...services(), ai: { keyInformation }, stopping: stopping.signal });
  const dealId = await deal(made);
  const before = made.store.get().deals[dealId];

  const result = await LookUpKeyInformation.run(made.store, { dealId });

  expect(result).toMatchObject({
    ok: false, error: { reason: 'stopped', message: 'The host is stopping', cause },
  });
  expect(made.store.get().deals[dealId]).toMatchObject({
    memory: hasMemory ? memory : [],
    keyInfoAt: before.keyInfoAt,
    keyInfoError: before.keyInfoError,
  });
  if (!hasMemory) return;
  expect(result).toMatchObject({ error: {
    memoryNote: { memoryTopics: ['Price', 'Conditions'], undoOpId: expect.any(String) },
  } });
  const opId = result.ok ? undefined : result.error.memoryNote?.undoOpId;
  expect(await made.store.dispatch(Undo, { opId })).toMatchObject({ ok: true });
  expect(made.store.get().deals[dealId].memory).toEqual([]);
});

it('returns a fresh result for a lookup asked while another is running', async () => {
  const hooks = services();
  const entered = gate<void>();
  const release = gate<void>();
  const firstReply = { sent: 1, parties: [party], changes: [], notes: [] };
  const secondReply: KeyInformationResult = {
    sent: 1,
    parties: [],
    changes: [{ topic: 'details', text: '## Price\nThe purchase price is $2 million.\n' }],
    notes: [],
  };
  const keyInformation = vi.fn(async () => ok(secondReply)).mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return ok(firstReply);
  });
  const made = make({ ...hooks, ai: { keyInformation } });
  const dealId = await deal(made);
  const first = LookUpKeyInformation.run(made.store, { dealId });
  let second: typeof first;
  try {
    await entered.promise;
    second = LookUpKeyInformation.run(made.store, { dealId });
  } finally {
    release.resolve();
  }
  expect(await first).toMatchObject({ ok: true, value: firstReply });
  expect(await second).toMatchObject({ ok: true, value: secondReply });
});
