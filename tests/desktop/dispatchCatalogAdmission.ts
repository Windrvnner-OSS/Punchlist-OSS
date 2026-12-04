import { expect, test, vi } from 'vitest';
import { stopDraftAll } from '../../src/app/actions/draftAll';
import { bringIn } from '../../src/app/checklistImport';
import { createCatalogSession, dispatchCatalog } from '../../src/app/dispatchCatalog';
import type { Store } from '../../src/app/store';
import type { Item } from '../../src/domain/checklist';
import type { Operation, Question } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { id, noCatalogEffects, seedHeaders, withCatalogHost } from './dispatchCatalogFixture';
import { processTimeout } from './hostLifecycleHarness';
import { seed } from './hostLifecycleHarness';

const desktop = { kind: 'desktop' } as const;
const outside = { kind: 'outside' } as const;
const signedOut = { ok: false, error: { kind: 'rejected', reason: 'signedOut' } };

function signOutAfterLoad(store: Store) {
  const readOnly = vi.spyOn(store, 'readOnly');
  const loadDeal = store.loadDeal.bind(store);
  return vi.spyOn(store, 'loadDeal').mockImplementation(async (...args) => {
    await loadDeal(...args);
    readOnly.mockReturnValue('Sign in to make changes');
  });
}

test('catalog cold edit rechecks sign-in before writing', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const load = signOutAfterLoad(store);
    const notices = store.get().ui.toasts.length;
    const write = vi.spyOn(backend.repo, 'transaction');
    try {
      expect(await host.accept(({ store }) => dispatchCatalog(store, { name: 'EditQuestionField', input }, outside)))
        .toMatchObject(signedOut);
      expect(load).toHaveBeenCalledOnce();
      expect(write).not.toHaveBeenCalled();
      expect(store.get().ui.toasts).toHaveLength(notices + 1);
      const question = resultValue(await backend.repo.get('question', input.questionId));
      expect(question?.envelope.data as Question).toMatchObject({ text: 'Original' });
    } finally {
      vi.restoreAllMocks();
    }
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('catalog cold technology swap writes both checklist changes with the deal edit', async () => {
  let dealId: string;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const load = vi.spyOn(store, 'loadDeal');
    const transaction = vi.spyOn(backend.repo, 'transaction');
    const input = { dealId, technology: 'CCGT', swap: true };
    const peer = createCatalogSession(store, desktop);
    const preview = resultValue(await host.accept(() => peer.dispatch({ name: 'EditDeal', input })));
    expect(preview).toMatchObject({ kind: 'confirmation', impact: { off: 1, on: 1 } });
    if (preview.kind !== 'confirmation') throw new Error('Expected checklist confirmation');
    expect(transaction).not.toHaveBeenCalled();
    const receipt = resultValue(await host.accept(() => peer.confirm(preview.receipt, { kind: 'approve' })));
    expect(receipt.kind).toBe('command');
    const items = resultValue(await backend.repo.list('item', dealId)).map(({ envelope }) => envelope.data as Item);
    expect(items.map(({ text, off }) => [text, off]).sort()).toEqual([
      ['Air permit issued', false], ['LNG supply agreement executed', true],
    ]);
    expect(load).toHaveBeenCalledExactlyOnceWith(dealId, { gaps: false });
    const touched = transaction.mock.calls
      .map(([change]) => change.writes.filter(({ kind }) => kind === 'deal' || kind === 'item').map(({ kind }) => kind))
      .filter((kinds) => kinds.length);
    expect(touched).toEqual([['deal', 'item', 'item']]);
    const journal = resultValue(await backend.repo.list('op'));
    const swap = journal.find(({ envelope }) => (envelope.data as Operation).command === 'EditDeal');
    expect(swap?.envelope.data).toMatchObject({ inverse: { command: 'EditDeal' } });
  }, async (options) => {
    ({ dealId } = await seed(options, { technology: 'LNG' }, async (store) => {
      for (const [name, text] of [['LNG', 'LNG supply agreement executed'], ['CCGT', 'Air permit issued']]) {
        resultValue(await bringIn(store, {
          layer: 'technology', name, items: [{ text }], file: 'list.xlsx', fileDate: '',
        }));
      }
    }));
  });
}, processTimeout);

const qaRow = {
  n: 7, text: 'Who signs?', askedBy: 'Counsel', workstream: 'Legal', priority: '', status: '',
  received: '', responded: '', response: '', respondedBy: '',
};

test('catalog signed-out actions refuse before loads and writes', async () => {
  const dealId = id(0);
  await withCatalogHost((host) => noCatalogEffects(host, async (store) => {
    const readOnly = vi.spyOn(store, 'readOnly').mockReturnValue('Sign in to make changes');
    try {
      const input = { dealId, mode: 'merge', rows: [qaRow] };
      expect(await dispatchCatalog(store, { name: 'ApplyQaImport', input }, desktop)).toMatchObject(signedOut);
      for (const name of [
        'ApplyIssuesList', 'ApplyChecklistImport', 'ApplyUnresolved', 'CheckEverything', 'DraftAll', 'IndexDeal',
        'KeepImportedLog', 'LookForNewDocuments', 'RequestQuestionDraft', 'UpdateQaLog',
      ]) {
        const action = {
          name,
          get input(): never { throw new Error('Unexpected input access'); },
        };
        expect(await dispatchCatalog(store, action, desktop), name).toMatchObject(signedOut);
      }
      expect(await dispatchCatalog(store, { name: 'GetDeal', input: { deal: dealId } }, outside))
        .toMatchObject({ ok: true });
    } finally {
      readOnly.mockRestore();
    }
  }), (options) => seedHeaders(options, ['Project Original'], 1));
}, processTimeout);

test('catalog batch lets the host close after sign-out during the batch', async () => {
  let dealId: string;
  await withCatalogHost(async (host) => {
    const { store, retired } = host.active()!;
    const peer = createCatalogSession(store, desktop, retired);
    const preview = resultValue(await host.accept(() => peer.dispatch({ name: 'DraftAll', input: { dealId } })));
    if (preview.kind !== 'confirmation') throw new Error('Expected batch confirmation');
    const batch = host.accept(() => peer.confirm(preview.receipt, { kind: 'approve' }));
    let reportPoll!: () => void;
    const poll = new Promise<void>((resolve) => { reportPoll = resolve; });
    const timer = globalThis.setTimeout;
    const timeout = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      if (store.get().ui.batch?.dealId === dealId) reportPoll();
      return timer(callback, delay, ...args);
    });
    let closing: Promise<void> | undefined;
    const readOnly = vi.spyOn(store, 'readOnly').mockImplementation(() => {
      if (store.get().ui.batch?.dealId !== dealId) return null;
      closing ??= host.close();
      return 'Sign in to make changes';
    });
    try {
      expect(await Promise.race([batch, poll])).toMatchObject({
        ok: true, value: { kind: 'action', data: [{ outcome: 'skipped' }] },
      });
      expect(closing).toBeDefined();
      await closing;
    } finally {
      stopDraftAll(store, dealId);
      readOnly.mockRestore();
      timeout.mockRestore();
      await batch;
    }
  }, async (options) => { ({ dealId } = await seed(options)); });
}, processTimeout);

test.each([outside, desktop])('catalog $kind addition keeps Undo', async (context) => {
  let dealId: string;
  await withCatalogHost(async (host) => {
    const input = { dealId, items: [{ text: 'Provide the signed agreement', from: [{ layer: 'deal' }] }] };
    const { store, backend } = host.active()!;
    const peer = createCatalogSession(store, context);
    const receipt = resultValue(await host.accept(() => peer.dispatch({ name: 'AddDealItems', input })));
    if (receipt.kind !== 'command') throw new Error('Expected an operation');
    const operation = resultValue(await backend.repo.get('op', receipt.opId));
    expect(operation?.envelope.data).toMatchObject({ inverse: { command: 'SetItemsOff' } });
    resultValue(await host.accept(() => peer.dispatch({ name: 'Undo', input: { opId: receipt.opId } })));
    const items = resultValue(await backend.repo.list('item', dealId));
    expect(items.map(({ envelope }) => envelope.data)).toMatchObject([{ text: input.items[0].text, off: true }]);
  }, async (options) => { ({ dealId } = await seed(options)); });
}, processTimeout);

test.each([outside, desktop])('catalog $kind addition refuses the creation flag', async (context) => {
  let dealId: string;
  await withCatalogHost(async (host) => {
    const input = { dealId, items: [{ text: 'Provide the signed agreement', from: [{ layer: 'deal' }] }], fresh: true };
    const peer = createCatalogSession(host.active()!.store, context);
    const result = await host.accept(() => peer.dispatch({ name: 'AddDealItems', input }));
    expect(result).toMatchObject({
      ok: false, error: { kind: 'invalid', fields: { fresh: expect.any(String) } },
    });
  }, async (options) => { ({ dealId } = await seed(options)); });
}, processTimeout);
