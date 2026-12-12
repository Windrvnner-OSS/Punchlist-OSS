import { processDeadlines } from '../setup/processDeadlines';
// DealStatus and AppStatus: what the screens' status areas show, as data (step 3 of the CLI plan).
import { expectOk } from '../expectOk';
import { chained } from '../../src/domain/errors';
import { describe, expect, it, vi } from 'vitest';
import { render } from '../../src/cli/output';
import { APP_VERSION } from '../../src/app/appVersion';
import { AppStatus, DealStatus } from '../../src/app/actions/readStatus';
import { questionCounts, findingCounts } from '../../src/app/dealCounts';
import { dealFindings, dealQuestions } from '../../src/app/state';
import { listId, ListRecord } from '../../src/domain/checklist';
import { ok } from '../../src/domain/result';
import { failDealLoads, largeDeal, make, refusal } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

async function busyDeal() {
  const made = make();
  const dealId = await largeDeal(made);
  return { made, dealId };
}

const read = async (made: ReturnType<typeof make>, deal: string) => {
  const result = await DealStatus.run(made.store, DealStatus.input.parse({ deal }));
  if (!result.ok) throw chained(result.error.message, result.error);
  return result.value;
};

describe('DealStatus', () => {
  it('reports a failed key information lookup so it can be retried', async () => {
    const { made, dealId } = await busyDeal();
    Object.assign(made.store.get().deals[dealId], { keyInfoError: 'The service is unavailable' });
    const status = await read(made, dealId);
    expect(status).toMatchObject({ keyInformationError: 'Key information not looked up: The service is unavailable' });
  });

  it('distinguishes a failed rerun from a deal that has never been looked up', async () => {
    const { made, dealId } = await busyDeal();
    Object.assign(made.store.get().deals[dealId], {
      keyInfoAt: '2026-11-02T10:00:00.000Z', keyInfoError: 'The service is unavailable',
    });
    expect(await read(made, dealId)).toMatchObject({
      keyInformationError: 'Key information lookup failed: The service is unavailable',
    });
  });

  it('counts the deal\'s questions, findings and checklist as the Overview does', async () => {
    const { made, dealId } = await busyDeal();
    const status = await read(made, dealId);
    expect(status.counts.questions).toEqual(questionCounts(made.store.get(), dealId));
    expect(status.counts.findings).toEqual(findingCounts(made.store.get(), dealId));
    expect(status.counts.questions.total).toBe(dealQuestions(made.store.get(), dealId).length);
    expect(status.counts.findings.total).toBe(dealFindings(made.store.get(), dealId).length);
    expect(status.counts.checklist?.all).toBeGreaterThan(0);
  });

  it("lists only this deal's missing folders, not the totals of a search across every deal", async () => {
    const { made, dealId } = await busyDeal();
    made.store.get().activity.missingFolders = {
      placed: 3, missing: 2,
      tops: [{ top: 'D:/Rooms', folders: [{ dealId, folder: 'Legal' }, { dealId: 'another-deal', folder: 'Tax' }] }],
      empty: [{ dealId: 'another-deal', folder: 'Old' }],
    };
    const status = await read(made, dealId);
    expect(status.missingFolders).toEqual({ folders: [{ top: 'D:/Rooms', dealId, folder: 'Legal' }], empty: [] });
  });

  it('reports Draft all, reassess, memo and indexing progress for this deal only', async () => {
    const { made, dealId } = await busyDeal();
    const activity = made.store.get().activity;
    activity.batch = { dealId, total: 2000, done: 640, stopping: false };
    const own = dealFindings(made.store.get(), dealId).slice(0, 2).map(({ id }) => id);
    const state = made.store.get();
    state.findings.f_elsewhere = { ...state.findings[own[0]], id: 'f_elsewhere', dealId: 'another-deal' };
    activity.reassessing = [...own, 'f_elsewhere'];
    activity.memoBusy = [dealId];
    activity.indexStalled = [dealId];
    activity.indexWhy[dealId] = 'Disk is full';
    const status = await read(made, dealId);
    expect(status.draftAll).toEqual({ total: 2000, done: 640, stopping: false });
    expect(status.reassessing).toEqual(own);
    expect(status.memo).toBe(true);
    expect(status.indexing).toMatchObject({ stalled: true, why: 'Disk is full' });
    activity.batch = { dealId: 'other', total: 5, done: 1, stopping: false };
    expect((await read(made, dealId)).draftAll).toBeNull();
  });

  it('lists the interrupted work with the handle Retry and Discard take', async () => {
    const { made, dealId } = await busyDeal();
    const { ops } = made.store.get();
    ops.op_a = { id: 'op_a', command: 'DraftAll', input: {}, targets: [], dealId, state: 'interrupted',
      startedAt: '2026-11-02T10:00:00.000Z', error: 'The app closed' } as never;
    ops.op_b = { id: 'op_b', command: 'EditDeal', input: {}, targets: [], dealId: 'other', state: 'interrupted',
      startedAt: '2026-11-02T10:00:00.000Z' } as never;
    ops.op_c = { id: 'op_c', command: 'EditDeal', input: {}, targets: [], dealId, state: 'succeeded',
      startedAt: '2026-11-02T10:00:00.000Z' } as never;
    const status = await read(made, dealId);
    const interrupted = status.interrupted.map((op) => [op.id, op.command, op.error]);
    expect(interrupted).toEqual([['op_a', 'DraftAll', 'The app closed']]);
  });

  it('includes both retryable states and their error text in the JSON deal status', async () => {
    const { made, dealId } = await busyDeal();
    const { ops } = made.store.get();
    const startedAt = '2026-11-02T10:00:00.000Z';
    ops.op_a = { id: 'op_a', command: 'DraftAll', input: {}, targets: [], dealId,
      state: 'interrupted', startedAt, error: 'The app closed' };
    ops.op_b = { id: 'op_b', command: 'EditDeal', input: {}, targets: [], dealId,
      state: 'failed', startedAt, error: 'Disk is full' };
    const status = await read(made, dealId);
    const result = ok({ kind: 'action' as const, data: status });
    const json = JSON.parse(render('status', null, result, 'json').text);
    expect(json.data.interrupted).toMatchObject([
      { id: 'op_a', state: 'interrupted', error: 'The app closed' },
      { id: 'op_b', state: 'failed', error: 'Disk is full' },
    ]);
    const text = JSON.parse(render('status', null, result, 'text').text);
    expect(text.interrupted).toEqual([
      { id: 'op_a', command: 'DraftAll', targets: [], error: 'The app closed', startedAt, hasInverse: false },
    ]);
  });

  it('says why the deal is read-only: two versions or signed out', async () => {
    const { made, dealId } = await busyDeal();
    expect((await read(made, dealId)).readOnly).toBeNull();
    made.store.get().conflicts[dealId] = { kind: 'deal', id: dealId, dealId, versions: [{}, {}] } as never;
    expect((await read(made, dealId)).readOnly).toContain('has two versions. Choose one first');
    delete made.store.get().conflicts[dealId];
    made.store.get().signin = { out: true, sso: false, apiKey: true };
    expect((await read(made, dealId)).readOnly).toContain('Sign in to');
  });

  it('reads the last check from the backend, as the Overview polls it', async () => {
    const at = '2026-11-02T10:00:00.000Z';
    const checked = async () => ok({
      at, offerDeep: { size: 10, overturned: 2 }, left: { items: 3, findings: 1, at, changed: false },
    });
    const made = make({ ai: { checked } });
    const dealId = await largeDeal(made);
    const status = await read(made, dealId);
    expect(status.check).toMatchObject({ at, left: { items: 3, findings: 1 }, offerDeep: { overturned: 2 } });
    expect(status.check?.line).toMatchObject({ kind: 'left', warn: true, rest: 4 });
  });

  it('refuses, rather than counting zero, when the deal will not load', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    made.store.get().dealLoad[dealId] = 'idle' as never;
    failDealLoads(made);
    const result = await DealStatus.run(made.store, DealStatus.input.parse({ deal: dealId }));
    expect(refusal(result)?.kind).toBe('unreachable');
  });
});

describe('AppStatus', () => {
  it('reports the account, connection, sign-in, models, notices and the firm lists', async () => {
    const made = make();
    await made.store.boot();
    const state = made.store.get();
    state.net = { down: true };
    state.signin = { out: true, sso: true, apiKey: false };
    state.models = [{ id: 'm1', name: 'Model one' }, { id: 'm2', name: 'Model two' }];
    state.sessionDefaultModel = 'm2';
    made.store.toast('Check finished', 'done');
    const result = await AppStatus.run(made.store, AppStatus.input.parse({}));
    expectOk(result);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      boot: { stage: 'ready' }, connection: { down: true }, signin: { out: true, sso: true, apiKey: false },
      models: [{ id: 'm1' }, { id: 'm2' }], defaultModel: 'm2',
    });
    // the build writes the version in; a test run has none, so the read gives the text the build defined
    expect(result.value.version).toBe(APP_VERSION);
    expect(result.value.user).toEqual(state.user);
    expect(result.value.notices.map((notice) => notice.text)).toContain('Check finished');
    expect(Array.isArray(result.value.firmLists)).toBe(true);
  });

  it('shows each firm list with who brought it in, when, its items and its competing versions', async () => {
    const made = make();
    await made.store.boot();
    const state = made.store.get();
    const stamp = '2026-03-02T09:00:00.000Z';
    const lists = [['broad', ''], ['sector', 'Wind'], ['sector', 'Solar']] as const;
    for (const [layer, name] of lists) {
      const id = listId(layer, name);
      state.firmList[id] = ListRecord.parse({
        id, rev: 1, createdAt: stamp, updatedAt: stamp, layer, name, by: 'Dana', at: stamp,
        items: Array.from({ length: layer === 'broad' ? 120 : 30 }, (_, n) => ({ text: `Item ${n}` })),
      });
    }
    const windId = listId('sector', 'Wind');
    state.conflicts[windId] = { id: windId, kind: 'firmList', versions: [{}, {}] } as never;
    const result = await AppStatus.run(made.store, AppStatus.input.parse({}));
    expectOk(result);
    if (!result.ok) return;
    expect(result.value.firmLists).toEqual([
      { layer: 'broad', name: '', id: listId('broad', ''), items: 120, by: 'Dana', at: stamp, versions: 1 },
      { layer: 'sector', name: 'Solar', id: listId('sector', 'Solar'), items: 30, by: 'Dana', at: stamp, versions: 1 },
      { layer: 'sector', name: 'Wind', id: windId, items: 30, by: 'Dana', at: stamp, versions: 2 },
    ]);
    expect(result.value.firmTotals).toEqual({ lists: 3, items: 180, general: true });
  });
});
