import { processDeadlines } from '../setup/processDeadlines';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion } from '../../src/app/commands/questions';
import * as storeSettlement from '../../src/app/settled';
import type { Plan } from '../../src/app/command';
import { markCut } from '../../src/backend/stopCut';
import { fail, ok, resultValue } from '../../src/domain/result';
import { installErrorNotes } from '../../src/ports/errorNotes';
import type { Version } from '../../src/ports';
import { disk, memRepo } from '../adapters/memRepo';
import { MemoryLocal } from '../adapters/local';
import { createStoreFixture } from './storeFixture';

vi.setConfig(processDeadlines('testTimeout'));

const { makeStore, clock, resetIds } = createStoreFixture();

describe('Store', () => {
  beforeEach(resetIds);
  afterEach(() => {
    installErrorNotes(undefined);
    vi.restoreAllMocks();
  });

  it('keeps a separate receipt cause in the command failure and journal', async () => {
    const kv = disk();
    const repo = memRepo(clock.now, kv);
    const { store } = makeStore(kv, repo);
    await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
    const dealId = Object.keys(store.get().deals)[0];
    const cause = 'Stand-in (test-model): disk refused ä\nexact detail';
    const thrown = new Error('Saving receipt', { cause });
    const refused = fail({ kind: 'failed', message: thrown.message, cause });
    const settle = storeSettlement.settled;
    // The normal settlement renders throws into one message. Inject a separate cause at its Result seam.
    vi.spyOn(storeSettlement, 'settled').mockImplementation((call, onThrow) =>
      settle(async () => call().catch((error) => {
        if (error === thrown) return refused;
        throw error;
      }), onThrow));
    const save = repo.transaction.bind(repo);
    vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      if (tx.writes.some((write) => write.kind === 'question')) throw thrown;
      return save(tx);
    });
    const diagnostic = `Saving receipt: ${cause}`;
    const result = await store.dispatch(CreateQuestion, { dealId, text: 'Not written' });
    expect(result).toMatchObject({ ok: false, error: { cause: diagnostic } });
    expect(Object.values(store.get().ops)).toContainEqual(expect.objectContaining({
      command: 'CreateQuestion', state: 'failed', error: diagnostic,
    }));
  });

  it.each(['throw', 'null', 'stop'] as const)('owns a %s effect without undoing the parent write', async (outcome) => {
    const { store } = makeStore();
    await store.boot();
    const notes = vi.fn();
    installErrorNotes(notes);
    const reason = Object.assign(new Error('reply refused ä\nexact detail'), {
      provider: 'Stand-in', model: 'test-model',
    });
    const error = new Error('Reading reply', { cause: reason });
    const effect: NonNullable<Plan['effect']> = async () => {
      if (outcome === 'stop') throw markCut(error);
      if (outcome === 'throw') throw error;
      return null;
    };
    const command: typeof CreateDeal = {
      ...CreateDeal,
      plan: (...args) => {
        const planned = CreateDeal.plan(...args);
        return planned.ok ? ok({ ...planned.value, effect }) : planned;
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onEffect = vi.fn();
    const receipt = resultValue(await store.dispatch(command, { name: 'Datum', folders: [] }, { onEffect }));
    await store.settled(receipt.opId);
    expect(Object.values(store.get().deals).map((deal) => deal.name)).toEqual(['Project Datum']);
    expect(store.get().ops[receipt.opId]?.state).toBe('succeeded');
    expect(store.liveRequests.has(receipt.opId)).toBe(false);
    expect(onEffect).not.toHaveBeenCalled();
    const warnings = warn.mock.calls.slice();
    warn.mockRestore();
    if (outcome === 'throw') {
      expect(notes).toHaveBeenCalledExactlyOnceWith({
        what: 'running an effect',
        text: 'Stand-in (test-model): Reading reply: reply refused ä\nexact detail',
      });
    } else {
      expect(notes).not.toHaveBeenCalled();
      expect(warnings).toEqual([]);
    }
  });

  it('shows the exact cause of a refused heartbeat', async () => {
    const local = new MemoryLocal();
    const write = local.write.bind(local);
    const cause = 'Stand-in (test-model): disk refused ä\nexact detail';
    vi.spyOn(local, 'write').mockImplementation((key, value) => key === 'alive'
      ? fail({ kind: 'failed', message: 'Could not write', cause })
      : write(key, value));
    const { store } = makeStore(disk(), undefined, local);
    await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
    expect(store.get().ui.toasts).toContainEqual(expect.objectContaining({
      text: `The host heartbeat could not be saved. Could not write (${cause})`,
    }));
  });

  it('shows the exact cause of a refused check without marking it complete', async () => {
    const { store } = makeStore();
    await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
    const dealId = Object.keys(store.get().deals)[0];
    const cause = 'Stand-in (test-model): check refused ä\nexact detail';
    store.services.ai.checkAll = async () => fail({ kind: 'rejected', message: 'Could not check', cause });
    await store.checkEverything(dealId);
    expect(store.get().checks[dealId]).toMatchObject({ at: null });
    expect(store.get().ui.toasts).toContainEqual(expect.objectContaining({
      text: `Could not check (${cause})`,
    }));
  });

  it('keeps a refused deal list’s cause in the startup status', async () => {
    const kv = disk();
    const repo = memRepo(clock.now, kv);
    const list = repo.list.bind(repo);
    const cause = 'Stand-in (test-model): disk refused ä\nexact detail';
    vi.spyOn(repo, 'list').mockImplementation((kind, dealId) => kind === 'deal'
      ? Promise.resolve(fail({ kind: 'failed', message: 'Could not read', cause }))
      : list(kind, dealId));
    const { store } = makeStore(kv, repo);
    await store.boot();
    expect(store.get().boot).toMatchObject({ stage: 'deals', error: `Could not read (${cause})` });
  });

  it('notes every schema issue on a quarantined record without rewriting it', async () => {
    const kv = disk();
    const repo = memRepo(clock.now, kv);
    const original = makeStore(kv, repo).store;
    await original.boot();
    await original.dispatch(CreateDeal, { name: 'Datum', folders: [] });
    const deal = Object.values(original.get().deals)[0];
    resultValue(await repo.transaction({ writes: [{
      kind: 'deal', id: deal.id, expectedRev: deal.rev, data: { ...deal, name: false, counterparty: false },
    }] }));
    const before = [...kv.shared.files];
    const notes = vi.fn();
    installErrorNotes(notes);
    const { store } = makeStore(kv);
    await store.boot();
    expect(store.get().deals[deal.id]).toBeUndefined();
    expect([...kv.shared.files]).toEqual(before);
    expect(notes).toHaveBeenCalledWith(expect.objectContaining({
      what: expect.stringContaining(`${deal.id} (revision`),
      text: expect.stringMatching(/"name"[\s\S]*"counterparty"/),
    }));
  });

  it('notes the issues of every version of a clashing deal that none can be read, and writes nothing', async () => {
    const kv = disk();
    const repo = memRepo(clock.now, kv);
    const original = makeStore(kv, repo).store;
    await original.boot();
    await original.dispatch(CreateDeal, { name: 'Datum', folders: [] });
    const deal = Object.values(original.get().deals)[0];
    const real = await repo.list('deal');
    const loaded = (real.ok ? real.value : []).find((entry) => entry.id === deal.id)!;
    const version = (id: string, extra: object) => ({
      id, by: 'u', from: 'pc', at: loaded.envelope.updatedAt, ...extra,
    }) as Version;
    const clash = {
      ...loaded,
      conflict: [
        version('a', { data: { ...deal, name: false } }),
        version('b', { data: null, deleted: true, held: { ...deal, counterparty: 7 } }),
      ],
    };
    const before = [...kv.shared.files];
    const notes = vi.fn();
    installErrorNotes(notes);
    vi.spyOn(repo, 'list').mockImplementation(async (kind) => (kind === 'deal' ? ok([clash]) : ok([])));
    const { store } = makeStore(kv, repo);
    await store.boot();
    expect(store.get().deals[deal.id]).toBeUndefined();
    expect([...kv.shared.files]).toEqual(before);
    const [first, second] = notes.mock.calls.map(([note]) => note);
    expect(first.what).toContain(`${deal.id} (revision ${loaded.rev}) version a`);
    expect(first.text).toMatch(/"name"/);
    expect(second.what).toContain('version b');
    expect(second.text).toMatch(/"counterparty"/);
  });
});
