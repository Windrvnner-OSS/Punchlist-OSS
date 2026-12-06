// @vitest-environment node
import './actionConfirmationRaces';
import './operationControlsCases';
import './operationRetryCases';
import './dealDeleteConfirmationCases';
import './confirmationWriteRaces';
import './confirmationPortfolioCases';
import { expect, test, vi } from 'vitest';
import { EditDeal } from '../../src/app/commands/deals';
import * as catalog from '../../src/app/catalog';
import { Deal, Operation, Question, wordingHash } from '../../src/domain/model';
import * as dispatch from '../../src/app/dispatchCatalog';
import type { Store } from '../../src/app/store';
import { resultValue } from '../../src/domain/result';
import { deferred, processTimeout, seed } from '../desktop/hostLifecycleHarness';
import { id, seedCatalogPortfolio, seedHeaders, withCatalogHost } from '../desktop/dispatchCatalogFixture';

const shared = [
  'ExportQuestions', 'ExportFindings', 'ExportItems', 'MakeDealMemo',
  'EditFinding', 'CreateQuestion', 'EditQuestionField', 'SetQuestionStatus', 'SetQuestionsStatus',
  'PreviewCloseSettledQuestions', 'PreviewUndoLastImport', 'SetResponse', 'RestoreQuestion',
  'DiscardDraft',
  'CreateFinding', 'SetFindingStatus', 'ReviewFinding', 'RestoreFinding', 'Reassess', 'AttachDocumentToFinding',
  'AttachSelectedFile', 'AttachChatFile', 'PreviewQaImport', 'RestoreVersion', 'RenumberQuestion', 'AddDealItems',
  'SetItemsOff', 'RegroupDealItems', 'BringInList', 'CheckEverything', 'DealBrief', 'OpenGaps',
  'ChecklistStanding', 'Chat', 'Chats', 'CheckAnswer', 'CheckSuggestion', 'DismissSuggestion', 'RequestQuestionDraft',
  'ListDeals', 'GetDeal', 'ListQuestions',
  'GetQuestion', 'ListFindings', 'GetFinding', 'ListChecklistItems', 'GetChecklistItem', 'ListOfferedItems',
  'ReadCitedPage', 'History', 'Conflicts', 'Deleted', 'DealStatus', 'AppStatus', 'Usage',
  'ListAvailableDeals', 'SearchAllDeals',
  'ListDocuments', 'GetDocument',
  'ReadSuggestions',
  'RankDocuments', 'ListFamilies', 'LinkDocuments', 'UnlinkDocuments', 'SetCurrentDraft',
  'IndexingProgress', 'IndexDeal', 'LookForNewDocuments', 'SearchDeal', 'PreviewUnresolved',
  'RetryUnresolved', 'ApplyUnresolved', 'Undo',
  'Retry', 'ReadDocumentFile', 'ReadSheet', 'SignIn', 'TeamFolder', 'Model',
  'PreviewIssuesList', 'ApplyIssuesList',
  'KeepImportedLog', 'MarkQuestionsSeen', 'PlaceKeptEdit', 'QaLogStatus', 'RetryQaLog', 'SetQaLogFolder',
  'RestoreFolder', 'ScanDealFolder', 'MissingFolders', 'LocateDealFolder', 'UseLocatedFolders',
  'ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport', 'ApplyChecklistImport',
  'UndoChecklistImport', 'StopDraftAll',
];

const confirmed = [
  'CreateDeal', 'AddFolders', 'RemoveFolder', 'EditDeal', 'DeleteDeal', 'DeleteQuestion',
  'DeleteFinding', 'RemoveIssuesList',
  'SetDealMember', 'UseAsResponse', 'AcceptDraft', 'DraftAll', 'ResolveConflict', 'DiscardOperation', 'ApplyQaImport',
  'CloseSettledQuestions', 'UndoLastImport',
];

test('both peers discover the hosted confirmation policy', () => {
  for (const client of ['desktop', 'outside'] as const) {
    const described = catalog.describeCatalog(client);
    expect(described.map(({ name }) => name).sort()).toEqual([...shared, ...confirmed].sort());
    expect(described.filter(({ confirms }) => confirms).map(({ name }) => name).sort()).toEqual(confirmed.sort());
  }
});

test('hosted input transforms once', async () => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const request = (name: string, input: unknown) => dispatch.parseHostedRequest(store, { name, input });
    expect(request('EditDeal', { dealId: 'Only', name: '  Revised  ' })).toMatchObject({
      ok: true, value: { input: { dealId: id(0), name: 'Project Revised' } },
    });
    expect(store.get().dealLoad[id(0)]).toBeUndefined();
    const legacyParser = vi.spyOn(EditDeal.input, 'safeParse');
    try {
      const peer = dispatch.createCatalogSession(store, { kind: 'outside' });
      await expect(peer.dispatch({ name: 'EditDeal', input: { dealId: 'Only', name: '  Revised  ' } }))
        .resolves.toMatchObject({ ok: true, value: { kind: 'command' } });
      expect(legacyParser).not.toHaveBeenCalled();
      expect(store.get().deals[id(0)].name).toBe('Project Revised');
    } finally {
      legacyParser.mockRestore();
    }
    expect(request('EditDeal', { dealId: 'Shared', name: 4 })).toMatchObject({
      ok: false, error: { kind: 'invalid', fields: { name: expect.any(String) } },
    });
    expect(request('EditDeal', { dealId: 'Shared', name: 'Revised' })).toMatchObject({
      ok: false, error: { kind: 'rejected', reason: 'ambiguous' },
    });
    expect(request('ResolveConflict', { dealId: '', recordId: 'firm list', keep: 'version' })).toMatchObject({
      ok: true, value: { input: { dealId: '' } },
    });
    const fields = [
      ['EditDeal', 'actor'], ['EditDeal', 'offBySwap'], ['DeleteDeal', 'seen'],
      ['AcceptDraft', 'replace'], ['RemoveIssuesList', 'approvedImpact'], ['AddDealItems', 'fresh'],
    ];
    for (const [name, field] of fields) {
      expect(request(name, { dealId: id(0), [field]: true })).toMatchObject({
        ok: false, error: { kind: 'invalid' },
      });
    }
    for (const name of ['RestoreList', 'ImportQuestions']) {
      expect(dispatch.parseHostedRequest(store, {
        name,
        get input(): never { throw new Error('Unexpected input access'); },
      })).toMatchObject({ ok: false, error: { kind: 'notFound', recordId: name } });
    }
  }, (options) => seedHeaders(options, ['Project Only', 'Project Shared', 'Project Shared'], 3));
}, processTimeout);

test('creation previews the matching twin', async () => {
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const before = await backend.repo.list('op');
    const peer = dispatch.createCatalogSession(store, { kind: 'outside' });
    const twin = await peer.dispatch({
      name: 'CreateDeal', input: { name: 'Only', counterparty: 'North', folders: [] },
    });
    expect(twin).toMatchObject({
      ok: true, value: {
        kind: 'confirmation', stage: 'approve',
        affected: [{ kind: 'deal', id: id(0), label: 'Project Only', rev: expect.any(Number) }],
      },
    });
    expect(await backend.repo.list('op')).toEqual(before);
    const distinct = await peer.dispatch({
      name: 'CreateDeal', input: { name: 'Other', counterparty: 'South', folders: [] },
    });
    expect(distinct).toMatchObject({ ok: true, value: { kind: 'command', opId: expect.any(String) } });
  }, async (options) => {
    await seedHeaders(options, ['Project Only', 'Project Other'], 2);
    const { composeBackend } = await import('../../src/backend/compose');
    const backend = composeBackend(options.backendOptions(options.folder));
    try {
      for (const index of [0, 1]) {
        const existing = await backend.repo.get('deal', id(index));
        if (!existing.ok || !existing.value) throw new Error('Missing seeded deal');
        const saved = await backend.repo.transaction({
          writes: [{
            kind: 'deal', id: id(index), expectedRev: existing.value.rev,
            data: { ...Deal.parse(existing.value.envelope.data), counterparty: 'North' },
          }],
        });
        expect(saved.ok).toBe(true);
      }
    } finally {
      await backend.close();
    }
  });
}, processTimeout);

test('membership previews removal', async () => {
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const peer = dispatch.createCatalogSession(store, { kind: 'desktop' });
    const before = await backend.repo.list('op');
    const removal = await peer.dispatch({ name: 'SetDealMember', input: { dealId: id(0), on: false } });
    expect(removal).toMatchObject({
      ok: true, value: {
        kind: 'confirmation', stage: 'approve',
        affected: [{ kind: 'deal', id: id(0), label: 'Project Only', rev: expect.any(Number) }],
      },
    });
    expect(await backend.repo.list('op')).toEqual(before);
    const addition = await peer.dispatch({ name: 'SetDealMember', input: { dealId: id(1), on: true } });
    expect(addition).toMatchObject({ ok: true, value: { kind: 'command', opId: expect.any(String) } });
  }, (options) => seedHeaders(options, ['Project Only', 'Project Other'], 1));
}, processTimeout);

test('edit previews actual checklist writes', async () => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const peer = dispatch.createCatalogSession(store, { kind: 'outside' });
    const dealId = id(0);
    await store.loadDeal(dealId);
    await direct(store, 'AddDealItems', { dealId, items: [{ text: 'Contracts', from: [{ layer: 'broad' }] }] });
    const [itemId] = Object.keys(store.get().items);
    await expect(peer.dispatch({
      name: 'EditDeal', input: { dealId, itemsOff: [itemId] },
    })).resolves.toMatchObject({
      ok: true, value: { kind: 'confirmation', impact: { off: 1, on: 0 } },
    });
    await expect(peer.dispatch({
      name: 'EditDeal', input: { dealId, name: 'Only' },
    })).resolves.toMatchObject({ ok: true, value: { kind: 'command', unchanged: true } });
    await expect(peer.dispatch({
      name: 'SetItemsOff', input: { dealId, off: [itemId] },
    })).resolves.toMatchObject({ ok: true, value: { kind: 'command' } });
  }, (options) => seedHeaders(options, ['Project Only'], 1));
}, processTimeout);

test('chat previews response replacement', async () => {
  await withSeededQuestion(async (store, input) => {
    const peer = dispatch.createCatalogSession(store, { kind: 'outside' });
    const { dealId, questionId } = input;
    const chat = (text: string) => peer.dispatch({ name: 'UseAsResponse', input: { dealId, questionId, text } });
    await expect(chat('Initial')).resolves.toMatchObject({ ok: true, value: { kind: 'command' } });
    await expect(chat('Replacement')).resolves.toMatchObject({
      ok: true, value: { kind: 'confirmation', impact: { response: 'Initial' } },
    });
    expect(store.get().questions[questionId].response).toBe('Initial');
  });
}, processTimeout);

test('question deletion names the question', async () => {
  await withSeededQuestion(async (store, input) => {
    const { dealId, questionId } = input;
    const peer = dispatch.createCatalogSession(store, { kind: 'outside' });
    await expect(peer.dispatch({ name: 'DeleteQuestion', input: { dealId, questionId } })).resolves.toMatchObject({
      ok: true, value: {
        kind: 'confirmation', affected: [{ kind: 'question', id: questionId, label: 'Original' }],
      },
    });
    expect(store.get().questions[questionId]).toBeDefined();
  });
}, processTimeout);

test('finding deletion names the finding', async () => {
  await withSeededQuestion(async (store, { dealId }) => {
    await direct(store, 'CreateFinding', { dealId, title: 'Covenant', workstream: 'Legal' });
    const [findingId] = Object.keys(store.get().findings);
    const peer = dispatch.createCatalogSession(store, { kind: 'desktop' });
    await expect(peer.dispatch({ name: 'DeleteFinding', input: { dealId, findingId } })).resolves.toMatchObject({
      ok: true, value: {
        kind: 'confirmation', affected: [{ kind: 'finding', id: findingId, label: 'Covenant' }],
      },
    });
    expect(store.get().findings[findingId]).toBeDefined();
  });
}, processTimeout);

test('folder removal identifies the existing folder', async () => {
  await withCatalogHost(async (host, options) => {
    const { store } = host.active()!;
    const dealId = id(0);
    const path = options.folder;
    await direct(store, 'AddFolders', { dealId, folders: [{ path, label: 'Contracts', files: 0, size: '0 B' }] });
    const peer = dispatch.createCatalogSession(store, { kind: 'outside' });
    await expect(peer.dispatch({ name: 'RemoveFolder', input: { dealId, path } })).resolves.toMatchObject({
      ok: true, value: { kind: 'confirmation', impact: { path, label: 'Contracts' } },
    });
    expect(store.get().deals[dealId].folders).toHaveLength(1);
  }, (options) => seedHeaders(options, ['Project Only'], 1));
}, processTimeout);

function direct(store: Store, name: string, input: unknown) {
  return store.dispatch(store.commandNamed(name)!, input).then(resultValue);
}

async function withSeededQuestion(work: (store: Store, input: Awaited<ReturnType<typeof seed>>) => Promise<void>) {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost((host) => work(host.active()!.store, input), async (options) => {
    input = await seed(options);
  });
}

test('list removal reports kept marks', async () => {
  await withSeededQuestion(async (store, { dealId }) => {
    await direct(store, 'ImportIssuesList', {
      dealId, doc: 'list-1', list: 'Issues.xlsx',
      points: [
        { n: '1', text: 'Review the covenant', title: 'Covenant', workstream: 'Legal' },
        { n: '2', text: 'Confirm the deadline', title: 'Deadline', workstream: 'Legal' },
      ],
    });
    const [findingId] = Object.keys(store.get().findings);
    await direct(store, 'EditFinding', { dealId, findingId, title: 'Edited covenant', body: [], workstream: 'Legal' });
    const peer = dispatch.createCatalogSession(store, { kind: 'outside' });
    await expect(peer.dispatch({ name: 'RemoveIssuesList', input: { dealId, doc: 'list-1' } })).resolves.toMatchObject({
      ok: true, value: { kind: 'confirmation', impact: { kept: 1, removed: 1 } },
    });
    expect(Object.keys(store.get().findings)).toHaveLength(2);
  });
}, processTimeout);

test('batch preview freezes eligible questions', async () => {
  await withSeededQuestion(async (store, { dealId, questionId }) => {
    const peer = dispatch.createCatalogSession(store, { kind: 'outside' });
    const result = resultValue(await peer.dispatch({ name: 'DraftAll', input: { dealId } }));
    expect(result).toMatchObject({
      kind: 'confirmation', affected: [{ kind: 'question', id: questionId, label: 'Original' }],
    });
    if (result.kind !== 'confirmation') throw new Error('Expected confirmation');
    expect(await peer.confirm(result.receipt, { kind: 'cancel' }))
      .toEqual({ ok: true, value: { kind: 'canceled' } });
    expect(store.get().questions[questionId].draft).toBeUndefined();
  });
}, processTimeout);

test('delete preview captures the first observation', async () => {
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const read = vi.spyOn(backend.repo, 'seen');
    const before = await backend.repo.list('op');
    const peer = dispatch.createCatalogSession(store, { kind: 'outside' });
    const result = resultValue(await peer.dispatch({ name: 'DeleteDeal', input: { dealId: id(0) } }));
    expect(result).toMatchObject({
      kind: 'confirmation', stage: 'typeDealName', impact: { dealLabel: 'Project Only' },
    });
    if (result.kind !== 'confirmation') throw new Error('Expected confirmation');
    expect(read).toHaveBeenCalledOnce();
    await expect(peer.confirm(result.receipt, { kind: 'typeName', name: 'project Only' })).resolves.toMatchObject({
      ok: false, error: { kind: 'rejected' },
    });
    const final = resultValue(await peer.confirm(result.receipt, { kind: 'typeName', name: 'Project Only' }));
    expect(final).toMatchObject({ kind: 'confirmation', stage: 'deleteFinal' });
    if (final.kind !== 'confirmation') throw new Error('Expected final confirmation');
    expect(await peer.confirm(final.receipt, { kind: 'cancel' })).toEqual({ ok: true, value: { kind: 'canceled' } });
    expect(read).toHaveBeenCalledOnce();
    expect(await backend.repo.list('op')).toEqual(before);
    expect(store.get().deals[id(0)]).toBeDefined();
  }, (options) => seedHeaders(options, ['Project Only'], 1));
}, processTimeout);

test('draft replacement asks before overwriting a saved response', async () => {
  await withSeededQuestion(async (store, { dealId, questionId }) => {
    const repo = store.services.repo;
    const saved = resultValue(await repo.get('question', questionId))!;
    const row = Question.parse(saved.envelope.data);
    const response = 'Original response from the team';
    const draft = { status: 'found', text: 'Draft from the documents', forWording: wordingHash(row.text) };
    resultValue(await repo.transaction({
      writes: [{ kind: 'question', id: questionId, expectedRev: saved.rev, data: { ...row, response, draft } }],
    }));
    const peer = dispatch.createCatalogSession(store, { kind: 'desktop' });
    const preview = resultValue(await peer.dispatch({ name: 'AcceptDraft', input: { dealId, questionId } }));
    expect(preview).toMatchObject({ kind: 'confirmation', stage: 'approve', impact: { response } });
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    expect(resultValue(await repo.get('question', questionId))?.envelope.data).toMatchObject({ response, draft });
    expect(resultValue(await peer.confirm(preview.receipt, { kind: 'cancel' }))).toEqual({ kind: 'canceled' });
    expect(resultValue(await repo.get('question', questionId))?.envelope.data).toMatchObject({ response, draft });
  });
}, processTimeout);

test('draft replacement preserves editor text', async () => {
  await withSeededQuestion(async (store, { dealId, questionId }) => {
    const repo = store.services.repo;
    const saved = resultValue(await repo.get('question', questionId))!;
    const row = Question.parse(saved.envelope.data);
    const draft = { status: 'found', text: 'Draft from the documents', forWording: wordingHash(row.text) };
    resultValue(await repo.transaction({
      writes: [{ kind: 'question', id: questionId, expectedRev: saved.rev, data: { ...row, draft } }],
    }));
    const peer = dispatch.createCatalogSession(store, { kind: 'desktop' });
    const input = { dealId, questionId, replacement: { over: '', typed: '  Exact typed response  ' } };
    const preview = resultValue(await peer.dispatch({ name: 'AcceptDraft', input }));
    expect(preview).toMatchObject({ kind: 'confirmation', impact: { typed: input.replacement.typed } });
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    expect(store.get().questions[questionId].response).toBe('');
    const accepted = resultValue(await peer.confirm(preview.receipt, { kind: 'approve' }));
    expect(accepted.kind).toBe('command');
    if (accepted.kind !== 'command') throw new Error('Expected command');
    resultValue(await store.undo(accepted.opId));
    expect(store.get().questions[questionId].response).toBe('  Exact typed response  ');
  });
}, processTimeout);

test('receipt belongs to one peer and runtime', async () => {
  await withSeededQuestion(async (store, { dealId, questionId }) => {
    const signal = new AbortController();
    const peer = dispatch.createCatalogSession(store, { kind: 'outside' }, signal.signal);
    const other = dispatch.createCatalogSession(store, { kind: 'outside' });
    const request = { name: 'DeleteQuestion', input: { dealId, questionId } };
    const preview = resultValue(await peer.dispatch(request));
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    request.input.questionId = 'changed after preview';
    await expect(other.confirm(preview.receipt, { kind: 'approve' })).resolves.toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
    signal.abort();
    await expect(peer.confirm(preview.receipt, { kind: 'approve' })).resolves.toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
    expect(store.get().questions[questionId]).toBeDefined();
  });
}, processTimeout);

test('only one answer consumes a receipt', async () => {
  await withSeededQuestion(async (store, { dealId, questionId }) => {
    const peer = dispatch.createCatalogSession(store, { kind: 'outside' });
    const preview = resultValue(await peer.dispatch({ name: 'DeleteQuestion', input: { dealId, questionId } }));
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    await expect(peer.confirm(preview.receipt, { kind: 'typeName', name: 'Original' })).resolves.toMatchObject({
      ok: false, error: { kind: 'invalid' },
    });
    const results = await Promise.all([
      peer.confirm(preview.receipt, { kind: 'approve' }),
      peer.confirm(preview.receipt, { kind: 'approve' }),
    ]);
    expect(results).toMatchObject([{ ok: true }, { ok: false, error: { kind: 'notFound' } }]);
    expect(store.get().questions[questionId]).toBeUndefined();
  });
}, processTimeout);

test('Undo uses the durable operation from either peer', async () => {
  await withSeededQuestion(async (store, { dealId, questionId }) => {
    const desktop = dispatch.createCatalogSession(store, { kind: 'desktop' });
    const outside = dispatch.createCatalogSession(store, { kind: 'outside' });
    for (const [writer, reader] of [[desktop, outside], [outside, desktop]]) {
      const edited = resultValue(await writer.dispatch({
        name: 'EditQuestionField', input: { dealId, questionId, field: 'text', value: 'Revised' },
      }));
      if (edited.kind !== 'command') throw new Error('Expected command');
      await expect(reader.dispatch({ name: 'Undo', input: { opId: edited.opId } })).resolves.toMatchObject({
        ok: true, value: { kind: 'command', opId: expect.any(String) },
      });
      expect(store.get().questions[questionId].text).toBe('Original');
    }
  });
}, processTimeout);

test('discard confirms only the displayed unfinished operation', async () => {
  await withSeededQuestion(async (store, { dealId, questionId }) => {
    await store.loadDeal(dealId);
    const repo = store.services.repo;
    const transaction = repo.transaction.bind(repo);
    const refusal = { kind: 'storageFull', message: 'Folder full' } as const;
    const failWrite = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => tx.writes.some(
      ({ kind }) => kind === 'question',
    ) ? { ok: false, error: refusal } : transaction(tx));
    try {
      expect(await store.dispatch(store.commandNamed('EditQuestionField')!, {
        dealId, questionId, field: 'text', value: 'Unsaved',
      })).toMatchObject({ ok: false, error: refusal });
    } finally {
      failWrite.mockRestore();
    }
    const [shown] = store.interruptedOps();
    const outside = dispatch.createCatalogSession(store, { kind: 'outside' });
    const desktop = dispatch.createCatalogSession(store, { kind: 'desktop' });
    const request = { name: 'DiscardOperation', input: { opId: shown.id } };
    const declined = resultValue(await outside.dispatch(request));
    if (declined.kind !== 'confirmation') throw new Error('Expected confirmation');
    expect(await outside.confirm(declined.receipt, { kind: 'cancel' })).toEqual({
      ok: true, value: { kind: 'canceled' },
    });
    const approved = resultValue(await desktop.dispatch(request));
    expect(approved).toMatchObject({ kind: 'confirmation', impact: { commandLabel: 'Question' } });
    if (approved.kind !== 'confirmation') throw new Error('Expected confirmation');
    await expect(desktop.confirm(approved.receipt, { kind: 'approve' })).resolves.toMatchObject({ ok: true });
    expect(resultValue(await repo.get('op', shown.id))?.envelope.data).toMatchObject({ state: 'discarded' });
    expect(store.get().questions[questionId].text).toBe('Original');
  });
}, processTimeout);

test('queued approval checks its actual write set', async () => {
  await withSeededQuestion(async (store, { dealId, questionId }) => {
    const peer = dispatch.createCatalogSession(store, { kind: 'outside' });
    const input = { dealId, questionId };
    const preview = resultValue(await peer.dispatch({ name: 'DeleteQuestion', input }));
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    const repo = store.services.repo;
    const transaction = repo.transaction.bind(repo);
    const entered = deferred<void>();
    const release = deferred<void>();
    const blocked = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      if (tx.writes.some(({ kind }) => kind === 'question')) {
        entered.resolve();
        await release.promise;
      }
      return transaction(tx);
    });
    try {
      const edit = direct(store, 'EditQuestionField', { ...input, field: 'text', value: 'Peer edit' });
      await entered.promise;
      const approval = peer.confirm(preview.receipt, { kind: 'approve' });
      release.resolve();
      await edit;
      await expect(approval).resolves.toMatchObject({
        ok: false, error: { kind: 'conflict', recordId: questionId, current: { text: 'Peer edit' } },
      });
      expect(store.get().questions[questionId].text).toBe('Peer edit');
      const journal = resultValue(await repo.list('op'));
      expect(journal.some(({ envelope }) => Operation.parse(envelope.data).command === 'DeleteQuestion')).toBe(false);
    } finally {
      release.resolve();
      blocked.mockRestore();
    }
  });
}, processTimeout);

test('question delete preserves a concurrent edit', async () => {
  await withSeededQuestion(async (store, { dealId, questionId }) => {
    const peer = dispatch.createCatalogSession(store, { kind: 'desktop' });
    const preview = resultValue(await peer.dispatch({ name: 'DeleteQuestion', input: { dealId, questionId } }));
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    const repo = store.services.repo;
    const transaction = repo.transaction.bind(repo);
    const update = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      if (tx.deletes?.some(({ id }) => id === questionId)) {
        const row = resultValue(await repo.get('question', questionId))!;
        resultValue(await transaction({
          writes: [{
            kind: 'question', id: questionId, expectedRev: row.rev,
            data: { ...Question.parse(row.envelope.data), text: 'Sync landed' },
          }],
        }));
      }
      return transaction(tx);
    });
    try {
      await expect(peer.confirm(preview.receipt, { kind: 'approve' })).resolves.toMatchObject({
        ok: false, error: { kind: 'conflict' },
      });
      expect(resultValue(await repo.get('question', questionId))?.envelope.data).toMatchObject({ text: 'Sync landed' });
      const ops = resultValue(await repo.list('op')).map(({ envelope }) => Operation.parse(envelope.data));
      expect(ops.filter(({ command }) => command === 'DeleteQuestion')).toMatchObject([{ state: 'failed' }]);
    } finally {
      update.mockRestore();
    }
  });
}, processTimeout);

test('conflict preview identifies each alternative', async () => {
  let seeded!: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    await store.loadDeal(seeded.dealId);
    const conflict = Object.values(store.get().conflicts).find(({ kind }) => kind === 'question')!;
    expect(conflict.versions).toHaveLength(2);
    const keep = conflict.versions[1].id;
    const peer = dispatch.createCatalogSession(store, { kind: 'outside' });
    const preview = await peer.dispatch({
      name: 'ResolveConflict', input: { dealId: seeded.dealId, recordId: conflict.id, keep },
    });
    expect(preview).toMatchObject({
      ok: true, value: {
        kind: 'confirmation', impact: { keep, conflict: {
          recordId: conflict.id,
          versions: conflict.versions.map(({ id, raw }) => ({ id, data: raw })),
        } },
      },
    });
  }, async (options) => { seeded = await seedCatalogPortfolio(options); });
}, processTimeout);
