import { ordinaryDocumentReply } from '../backend/documentReplies';
import { CATALOG } from '../fixtures/catalogEntries';
import { callHosted } from './hostedCatalogCall';
import { describe, expect, test, vi } from 'vitest';
import { GetDeal } from '../../src/app/actions/readDeals';
import * as catalog from '../../src/app/catalog';
import { hostedPolicy } from '../../src/app/catalogPolicy';
import { inputSchemaOf } from '../../src/app/commandSchema';
import { type ActionOutcome, createCatalogSession } from '../../src/app/dispatchCatalog';
import type { Store } from '../../src/app/store';
import { fail, ok, resultValue } from '../../src/domain/result';
import { createCatalogPeer } from '../../src/host/catalogPeer';
import type { RunningHost } from '../../src/host/lifecycle';
import * as runtime from '../../src/host/runtime';
import type { RecordKind } from '../../src/domain/model';
import { actor, id, noCatalogEffects, seedHeaders, seedWithDocument, withCatalogHost } from './dispatchCatalogFixture';
import { processTimeout, seed } from './hostLifecycleHarness';

const getDeal = (store: Store, deal: string) => callHosted(store, { name: 'GetDeal', input: { deal } });

const privateNames = [
  'ApplyDraft', 'ApplyReassessment', 'RecoverDrafts', 'RecordIndexingProgress', 'RecordQaLogExport',
  'RestoreFindingSnapshot', 'RestoreQuestionSnapshot', 'RestoreQuestionSnapshots', 'RestoreQaLogs',
  'RestoreIssuesList', 'RestoreList', 'ReopenConflict', 'RevertIssuesList', 'RevertImport',
  'TakeFromQaLog', 'ImportQuestions', 'ImportIssuesList', 'MoveQaLogFile', 'MoveQaLogFolder',
  'WriteFamilyLinks',
  'KeepQaLog', 'RequestDraft', 'AddUnresolved', 'ApplyItemResolution', 'RequestKeyInformation', 'ApplyKeyInformation',
];
const confirming = [
  'CreateDeal', 'RemoveFolder', 'EditDeal', 'DeleteDeal', 'DeleteQuestion', 'DeleteFinding', 'RemoveIssuesList',
  'SetDealMember', 'UseAsResponse', 'AcceptDraft', 'DraftAll', 'RemoveParties',
];
const sharedNames = [
  'EditFinding', 'CreateQuestion', 'EditQuestionField', 'SetQuestionStatus', 'SetQuestionsStatus',
  'CloseSettledQuestions', 'SetResponse', 'RestoreQuestion', 'DiscardDraft',
  'CreateFinding', 'SetFindingStatus', 'ReviewFinding', 'RestoreFinding', 'Reassess', 'AttachDocumentToFinding',
  'QaLogStatus', 'PlaceKeptEdit', 'SetQaLogFolder', 'KeepImportedLog', 'MarkQuestionsSeen',
  'RetryQaLog', 'AttachSelectedFile', 'PreviewQaImport', 'ApplyQaImport', 'PreviewUndoLastImport',
  'PreviewCloseSettledQuestions', 'UndoLastImport',
  'PreviewIssuesList', 'ApplyIssuesList', 'RemoveIssuesList',
  'ResolveConflict', 'RestoreVersion', 'RenumberQuestion', 'AddDealItems',
  'SetItemsOff', 'RegroupDealItems', 'BringInList', 'CheckEverything', 'CheckNewDocuments', 'DealBrief', 'OpenGaps',
  'ChecklistStanding', 'CheckAnswer', 'MarkItems', 'CheckSuggestion', 'DismissSuggestion', 'RequestQuestionDraft',
  'ReadMemory', 'AddParties', 'EditMemory', 'EditParties', 'LookUpKeyInformation',
  'ListDeals', 'GetDeal', 'ListQuestions', 'GetQuestion', 'ListFindings', 'GetFinding', 'ListChecklistItems',
  'GetChecklistItem', 'ListOfferedItems', 'ReadCitedPage', 'History', 'Conflicts', 'Deleted', 'DealStatus', 'AppStatus',
  'Usage', 'Calls',
  'ListAvailableDeals', 'SearchAllDeals', 'ListDocuments', 'GetDocument', 'ReadSuggestions', 'RankDocuments',
  'ListFailures', 'ListFamilies',
  'LinkDocuments', 'UnlinkDocuments', 'SetCurrentDraft', 'IndexingProgress', 'IndexDeal', 'LookForNewDocuments',
  'SearchDeal', 'PreviewUnresolved', 'RetryUnresolved', 'ApplyUnresolved',
  'ReadDocumentFile', 'ReadSheet', 'MakeDealMemo',
  'ExportQuestions', 'ExportItems', 'SignIn', 'TeamFolder', 'Model', 'StopHost',
  'AddFolders', 'RestoreFolder', 'ScanDealFolder', 'MissingFolders', 'LocateDealFolder', 'UseLocatedFolders',
  'ReadChecklistImport', 'ReviewChecklistImport', 'PreviewChecklistImport', 'ApplyChecklistImport',
  'UndoChecklistImport',
];

const publicNames = [
  ...sharedNames, ...confirming.filter((name) => !sharedNames.includes(name)), 'StopDraftAll',
  'Chat', 'Chats', 'AttachChatFile', 'Undo', 'DiscardOperation', 'Retry',
  'DismissNotice', 'RunNotice', 'KeepText', 'ReadKeptText', 'DiscardKeptText',
];
const cases = [
  ...privateNames.map((name) => ({ name, admitted: false })),
  ...publicNames.map((name) => ({ name, admitted: true })),
];

describe.each(cases)('catalog policy $name', ({ name, admitted }) => {
  test('describes and admits only public requests', async () => {
    await withCatalogHost((host) => noCatalogEffects(host, async (store) => {
      expect(catalog.describeCatalog().filter((entry) => entry.name === name)).toHaveLength(admitted ? 1 : 0);
      const request = {
        name,
        get input() {
          if (!admitted) throw new Error('Unexpected input access');
          return null;
        },
      };
      const result = await callHosted(store, request);
      expect(result).toMatchObject({ ok: false, error: { kind: admitted ? 'invalid' : 'notFound' } });
    }));
  }, processTimeout);
});

test('the hosted catalog lists each public entry once', () => {
  const described = catalog.describeCatalog();
  expect(described.map(({ name }) => name).sort()).toEqual([...publicNames].sort());
  expect(new Set(publicNames).size).toBe(publicNames.length);
  expect(described.filter(({ confirms }) => confirms).map(({ name }) => name).sort()).toEqual([
    ...confirming, 'AddFolders', 'UndoLastImport', 'ApplyQaImport', 'CloseSettledQuestions', 'ResolveConflict',
    'DiscardOperation', 'ApplyUnresolved',
  ].sort());
}, processTimeout);

test('catalog policy selects exactly the commands that prepare deal records', () => {
  const required = [
    'DeleteQuestion', 'DeleteFinding', 'RemoveIssuesList', 'UseAsResponse', 'AcceptDraft', 'EditFinding',
    'CreateQuestion', 'EditQuestionField', 'SetQuestionStatus', 'SetQuestionsStatus', 'CloseSettledQuestions',
    'SetResponse', 'RestoreQuestion', 'DiscardDraft', 'SetFindingStatus',
    'ReviewFinding', 'RestoreFinding', 'Reassess', 'AttachDocumentToFinding',
    'ResolveConflict', 'RestoreVersion', 'RenumberQuestion', 'AddDealItems', 'SetItemsOff', 'RegroupDealItems',
    'UndoLastImport',
  ];
  const actual = publicNames.map((name) => [name, hostedPolicy(name)?.loadRecords]).filter(([, load]) => load);
  expect(actual.sort())
    .toEqual([...required.map((name) => [name, true]), ['EditDeal', 'checklistEdit']].sort());
}, processTimeout);

test('catalog policy refuses unknown, inherited and private names without reading input', async () => {
  const request = {
    name: '',
    get input(): never { throw new Error('Unexpected input access'); },
  };
  for (const name of ['Unknown', 'constructor', 'toString', 'ApplyDraft', 'RequestDraft']) {
    request.name = name;
    expect(await callHosted({} as Store, request)).toMatchObject({
      ok: false, error: { kind: 'notFound', recordId: name },
    });
  }
}, processTimeout);

test('catalog lookup reports every original spelling among 200 deals without loading records', async () => {
  const names = ['Project Kestrel Ridge', 'Project Kestrel  Ridge', 'Project Kestrel\u00a0Ridge'];
  const onList = [...names, 'Project Kestrel ridge'];
  for (let index = onList.length; index < 200; index++) onList.push(`Project Unrelated ${index}`);
  const matches = [0, 3].map((index) => ({ id: id(index), name: onList[index] }));
  await withCatalogHost(
    (host) => noCatalogEffects(host, async (store) => {
      for (const reference of ['Kestrel Ridge', 'pRoJeCt Késtrél Ridge']) {
        const refused = await getDeal(store, reference);
        expect(refused).toMatchObject({ ok: false, error: { kind: 'rejected', reason: 'ambiguous' } });
        if (refused.ok || refused.error.kind !== 'rejected') throw new Error('Expected ambiguity');
        expect(refused.error.matches).toEqual(matches);
      }
      for (const index of [1, 2]) {
        expect(resultValue(await getDeal(store, names[index]))).toMatchObject({
          kind: 'action', data: { id: id(index), name: names[index] },
        });
      }
      expect(await GetDeal.run(store, { deal: 'Kestrel Ridge' })).toMatchObject({
        ok: false, error: { kind: 'notFound' },
      });
    }),
    (options) => seedHeaders(options, [...onList, names[0]], 200),
  );
}, processTimeout);

test('catalog lookup honors own IDs, membership and original name spelling', async () => {
  const names = ['Project  Unique', 'Project', `Project ${id(3)}`, 'Project Off list'];
  await withCatalogHost(
    (host) => noCatalogEffects(host, async (store) => {
      expect(resultValue(await getDeal(store, '  PrOjEcT  Únique  '))).toMatchObject({
        kind: 'action', data: { id: id(0), name: names[0] },
      });
      expect(await GetDeal.run(store, { deal: names[0] })).toMatchObject({ ok: false, error: { kind: 'notFound' } });
      expect(resultValue(await getDeal(store, id(3)))).toMatchObject({ kind: 'action', data: { id: id(3) } });
      for (const reference of ['Unique', 'Off list', 'constructor', 'toString']) {
        expect(await getDeal(store, reference)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
      }
      for (const reference of ['', ' \t\u00a0']) {
        const direct = await GetDeal.run(store, { deal: reference });
        expect(direct).toMatchObject({ ok: false, error: { kind: 'invalid' } });
        expect(await getDeal(store, reference)).toStrictEqual(direct);
      }
    }),
    (options) => seedHeaders(options, names, 3),
  );
}, processTimeout);

type Schema = {
  properties?: Record<string, Record<string, unknown>>;
  anyOf?: Schema[];
  required?: string[];
};

function expectedSchema(schema: Schema, name: string): Schema {
  for (const branch of [schema, ...schema.anyOf ?? []]) {
    for (const slot of ['deal', 'dealId']) widenExpectedField(branch.properties?.[slot]);
    if (name === 'DeleteDeal') delete branch.properties?.seen;
    if (name === 'AddDealItems') delete branch.properties?.fresh;
  }
  return schema;
}

function widenExpectedField(field: Record<string, unknown> | undefined) {
  if (!field) return;
  for (const choice of (field.anyOf as Record<string, unknown>[] | undefined) ?? [field]) {
    if (choice.const === '') continue;
    delete choice.pattern;
    delete choice.minLength;
    choice.pattern = '\\S';
  }
}

test('catalog discovery widens exactly the reference slots and omits internal fields', () => {
  const described = catalog.describeCatalog();
  expect(new Set(described.map(({ name }) => name)).size).toBe(described.length);
  for (const { name, kind, description, confirms, inputSchema } of described) {
    const entry = catalog.hostedEntry(name)!;
    expect({ kind, description, confirms }).toEqual({
      kind: entry.kind, description: entry.description, confirms: entry.confirms || name === 'ResolveConflict',
    });
    expect(inputSchema, name).toEqual(expectedSchema(inputSchemaOf({ input: catalog.hostedInput(entry) }), name));
  }
}, processTimeout);

test('catalog admission reports canonical validation failures ahead of unresolved references', async () => {
  await withCatalogHost(
    (host, _options, service) => noCatalogEffects(host, async (store) => {
      const plan = vi.spyOn(store.commandNamed('EditQuestionField')!, 'plan');
      try {
        await expectCanonicalFailures(store);
        expect(plan).not.toHaveBeenCalled();
        expect(service.calls).toEqual([]);
      } finally {
        plan.mockRestore();
      }
    }),
    (options) => seedHeaders(options, ['Project Shared', 'Project Shared'], 2),
  );
}, processTimeout);

async function expectCanonicalFailures(store: Store) {
  const failures = [
    { name: 'EditQuestionField', input: { questionId: 4, field: 'unknown' } },
    { name: 'EditFinding', input: { findingId: 4, title: false } },
    { name: 'PreviewIssuesList', input: { text: '  ' } },
    { name: 'GetDeal', input: { deal: 4 } },
  ];
  for (const { name, input } of failures) {
    const entry = CATALOG.find((candidate) => candidate.name === name)!;
    const validReference = { ...input, dealId: id(0) };
    const canonical = entry.kind === 'command'
      ? await store.dispatch(entry, validReference)
      : await entry.run(store, validReference);
    expect(canonical).toMatchObject({ ok: false });
    for (const dealId of ['Missing', 'Shared', ' \t']) {
      expect(await callHosted(store, { name, input: { ...input, dealId } })).toEqual(canonical);
    }
  }
}

test('catalog admission keeps missing and non-string input and the literal firm-list scope', async () => {
  await withCatalogHost((host) => noCatalogEffects(host, async (store) => {
    const resolve = store.commandNamed('ResolveConflict')!;
    const input = { dealId: '', recordId: 'firm list', keep: 'version' };
    const canonical = await store.dispatch(resolve, input);
    expect(canonical).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(await callHosted(store, { name: resolve.name, input })).toEqual(canonical);
    for (const invalid of [{}, { deal: 42 }]) {
      const direct = await GetDeal.run(store, invalid as unknown as { deal: string });
      expect(await callHosted(store, { name: 'GetDeal', input: invalid })).toEqual(direct);
    }
  }));
}, processTimeout);

test('one public catalog peer can read a saved answer from another on the same host', async () => {
  await withCatalogHost(async (host) => {
    const runtime = host.active()!;
    const data = { text: 'The agreement is available.', sources: [] };
    const answer = vi.spyOn(runtime.backend.ai, 'answer').mockResolvedValue(ok(data));
    const first = createCatalogPeer(new AbortController().signal);
    const second = createCatalogPeer(new AbortController().signal);
    try {
      const asked = await first(runtime, { method: 'catalog.dispatch', payload: {
        name: 'Chat', input: { allDeals: true, message: 'Is the agreement available?' },
      } });
      expect(asked).toMatchObject({ ok: true, value: { data: { ...data, state: 'done' } } });
      const read = await second(runtime, { method: 'catalog.dispatch', payload: {
        name: 'Chats', input: { chat: '1' },
      } });
      expect(read).toMatchObject({
        ok: true, value: { data: { messages: [{ role: 'me' }, { role: 'ai', ...data }] } },
      });
      expect(answer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ dealIds: [id(0)] }));
    } finally {
      answer.mockRestore();
    }
  }, (options) => seedHeaders(options, ['Project Mine', 'Project Off List'], 1));
}, processTimeout);

test('catalog admission checks sign-in after policy and before validation or lookup', async () => {
  await withCatalogHost((host, _options, service) => noCatalogEffects(host, async (store) => {
    const readOnly = vi.spyOn(store, 'readOnly').mockReturnValue('Sign in to make changes');
    const admission = vi.spyOn(store, 'commandAdmission');
    const plan = vi.spyOn(store.commandNamed('EditQuestionField')!, 'plan');
    try {
      const request = { input: { dealId: 'Missing', questionId: 4, system: true } };
      expect(await callHosted(store, { name: 'RequestDraft', ...request }))
        .toMatchObject({ ok: false, error: { kind: 'notFound' } });
      expect(admission).not.toHaveBeenCalled();
      const notices = store.get().ui.toasts.length;
      expect(await callHosted(store, { name: 'EditQuestionField', ...request }))
        .toMatchObject({ ok: false, error: { kind: 'rejected', reason: 'signedOut' } });
      expect(admission).toHaveBeenCalledOnce();
      expect(store.get().ui.toasts).toHaveLength(notices + 1);
      expect(plan).not.toHaveBeenCalled();
      expect(service.calls).toEqual([]);
    } finally {
      plan.mockRestore();
      admission.mockRestore();
      readOnly.mockRestore();
    }
  }));
}, processTimeout);

function refuseDealRecords(backend: Parameters<typeof runtime.hostServices>[0]) {
  const list = backend.repo.list.bind(backend.repo);
  backend.repo.list = (kind, dealId) => kind === 'question'
    ? Promise.resolve(fail({ kind: 'unreachable', message: 'Record loader refused' }))
    : list(kind, dealId);
  return runtime.hostServices(backend);
}

test('catalog admission refuses a cold command before planning when its records cannot load', async () => {
  let edit!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host, _options, service) => {
    const { backend, store } = host.active()!;
    const command = store.commandNamed('EditQuestionField')!;
    const plan = vi.spyOn(command, 'plan');
    const transaction = vi.spyOn(backend.repo, 'transaction');
    try {
      const request = { name: command.name, input: edit };
      const result = await host.accept(({ store }) => callHosted(store, request));
      expect(result).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
      expect(plan).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      expect(service.calls).toEqual([]);
    } finally {
      plan.mockRestore();
      transaction.mockRestore();
    }
  }, async (options) => { edit = await seed(options); }, refuseDealRecords);
}, processTimeout);

test.each([
  { name: 'DeleteDeal', fields: { typedName: 'Project Original' }, resultKind: 'tombstone' as const },
  { name: 'EditDeal', fields: { name: 'Revised' }, resultKind: 'deal' as const },
])('catalog $name matches direct execution when records cannot load', async ({ name, fields, resultKind }) => {
  const dealId = id(0);
  async function run(viaCatalog: boolean) {
    return withHeaderCommand(viaCatalog, name, { dealId, ...fields }, resultKind);
  }
  const direct = await run(false);
  expect(direct.durable).toMatchObject(resultKind === 'deal'
    ? { name: 'Project Revised' }
    : { title: 'Project Original', kind: 'deal' });
  expect(await run(true)).toEqual(direct);
}, processTimeout);

async function withHeaderCommand(viaCatalog: boolean, name: string, input: object, kind: RecordKind) {
  return withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const load = vi.spyOn(store, 'loadDeal');
    const receipt = resultValue(await host.accept<ActionOutcome | { opId: string }>(({ store }) => viaCatalog
      ? name === 'DeleteDeal'
        ? callHosted(store, { name, input: { dealId: id(0) } },
          { kind: 'typeName', name: 'Project Original' }, { kind: 'approve' })
        : callHosted(store, { name, input })
      : store.dispatch(store.commandNamed(name)!, input)));
    expect(load).not.toHaveBeenCalled();
    if (viaCatalog) expect(receipt).toMatchObject({ kind: 'command' });
    if (!('opId' in receipt)) throw new Error('Missing command receipt');
    const { opId } = receipt;
    const durable = resultValue(await backend.repo.get(kind, id(0)))?.envelope.data;
    const op = resultValue(await backend.repo.get('op', opId))!.envelope.data;
    expect(op).toMatchObject({ command: name, state: 'succeeded' });
    if (kind === 'tombstone') expect(resultValue(await backend.repo.get('deal', id(0)))).toBeNull();
    return { opId, durable, audit: resultValue(await backend.repo.audit(id(0))) };
  }, (options) => seedHeaders(options, ['Project Original'], 1), (backend) => ({
    ...refuseDealRecords(backend),
    clock: { now: () => '2026-12-03T00:00:00.000Z' },
    ids: { next: (prefix) => `${prefix}_00000000000000000000000000` },
  }));
}

test('catalog DeleteDeal requires the typed prefix and case and refuses a supplied snapshot', async () => {
  await withCatalogHost(
    (host) => noCatalogEffects(host, async (store) => {
      for (const typedName of ['Original', 'project Original']) {
        const input = { dealId: 'Original' };
        expect(await callHosted(store, { name: 'DeleteDeal', input }, { kind: 'typeName', name: typedName })).toMatchObject({
          ok: false, error: { kind: 'rejected', message: 'Type the deal name exactly to delete it' },
        });
      }
      const input = { dealId: 'Original', seen: {} };
      expect(await callHosted(store, { name: 'DeleteDeal', input })).toMatchObject({
        ok: false, error: { kind: 'invalid', fields: { seen: expect.any(String) } },
      });
    }),
    (options) => seedHeaders(options, ['Project Original'], 1),
  );
}, processTimeout);

test.each([
  { name: 'UseAsResponse', fields: { text: '  From chat.  ' } },
  { name: 'EditQuestionField', fields: { field: 'text', value: 'Edited' } },
])('catalog $name preserves execution identity on a cold write', async ({ name, fields }) => {
  let seedInput!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId, questionId } = seedInput;
    expect(store.get().dealLoad[dealId]).toBeUndefined();
    const input = { dealId: 'Journal fixture', questionId, ...fields };
    expect(await callHosted(store, { name, input: { ...input, actor: 'Forged', system: true, quiet: true } }))
      .toMatchObject({ ok: false, error: { kind: 'invalid' } });
    const result = resultValue(await host.accept(({ store }) => callHosted(store, { name, input })));
    expect(result).toMatchObject({ kind: 'command', opId: expect.any(String) });
    if (result.kind !== 'command') throw new Error('Missing command receipt');
    const journal = resultValue(await backend.repo.get('op', result.opId));
    expect(journal?.envelope.data).toMatchObject({ state: 'succeeded', inverse: expect.anything() });
    const row = resultValue(await backend.repo.get('question', questionId));
    expect(row?.envelope.data).toMatchObject(name === 'UseAsResponse'
      ? { response: '  From chat.  ', provenance: { origin: 'chat', actor } }
      : { text: 'Edited' });
    const audit = resultValue(await backend.repo.audit(questionId));
    expect(audit.find((entry) => entry.opId === result.opId)?.actor).toBe(actor);
    if (name === 'EditQuestionField') await unchangedAndUndo(host, { name, input }, result.opId, questionId);
  }, async (options) => { seedInput = await seed(options); });
}, processTimeout);

async function unchangedAndUndo(
  host: RunningHost, request: { name: string; input: unknown }, opId: string, questionId: string,
) {
  await noCatalogEffects(host, async (store) => {
    const repeated = resultValue(await callHosted(store, request));
    expect(repeated).toMatchObject({ kind: 'command', unchanged: true });
  }, questionId);
  expect(await host.accept(({ store }) => callHosted(store, { name: 'Undo', input: { opId } })))
    .toMatchObject({ ok: true });
  const repo = host.active()!.backend.repo;
  expect(resultValue(await repo.get('question', questionId))?.envelope.data).toMatchObject({ text: 'Original' });
}

test('ranks documents on a cold deal through the outside catalog', async () => {
  let seeded!: Awaited<ReturnType<typeof seedWithDocument>>;
  await withCatalogHost(async (host) => {
    const { dealId, ref } = seeded;
    const { backend, store } = host.active()!;
    const snapshot = async () => ({
      journal: resultValue(await backend.repo.list('op')),
      audit: resultValue(await backend.repo.audit(dealId)),
    });
    expect(store.get().dealLoad[dealId]).toBeUndefined();
    const before = await snapshot();
    const request = { name: 'RankDocuments', input: { deal: 'Journal fixture', query: 'credit' } };
    expect(await host.accept(({ store }) => callHosted(store, request))).toEqual(ok({
      kind: 'action',
      data: {
        items: [{ docId: ref.docId, name: 'Credit.pdf', folder: 'Attachments', rank: 1 }],
        page: 1,
        pages: 1,
        total: 1,
        meaningIndex: null,
      },
    }));
    expect(store.get().dealLoad[dealId]).toBe('loaded');
    expect(await snapshot()).toEqual(before);
  }, async (options) => {
    seeded = await seedWithDocument(options);
  });
}, processTimeout);

test.each([
  { name: 'RequestQuestionDraft' },
  { name: 'DraftAll' },
])('catalog $name loads a cold deal and awaits the private ApplyDraft write', async ({ name }) => {
  let input!: Awaited<ReturnType<typeof seedWithDocument>>;
  const text = [[{ sentence: 'The credit agreement applies.', cites: [1] }]];
  await withCatalogHost(async (host, _options, service) => {
    const { questionId, ref } = input;
    const doc = `Attachments/${ref.doc}`;
    service.script = ({ prompt }) => {
      const document = ordinaryDocumentReply(prompt);
      if (document) return JSON.stringify(document);
      if (prompt.includes('Draft a response to this question')) {
        return JSON.stringify({ status: 'found', text, sources: [{ doc, page: 1 }] });
      }
      if (prompt.includes('This is turn 1 of')) return JSON.stringify({ tool: 'read', docs: [doc] });
      return JSON.stringify({ text: 'None.' });
    };
    expect(host.active()!.store.get().dealLoad[input.dealId]).toBeUndefined();
    const request = { name, input: { dealId: 'Journal fixture', ...(name === 'DraftAll' ? {} : { questionId }) } };
    const draft = await host.accept(({ store }) => callHosted(store, request, { kind: 'approve' }));
    const drafted = { questionId, outcome: 'drafted' };
    const data = name === 'DraftAll' ? [drafted] : drafted;
    expect(draft).toEqual(ok({ kind: 'action', data }));
    const { repo } = host.active()!.backend;
    expect(resultValue(await repo.get('question', questionId))?.envelope.data).toMatchObject({
      draft: {
        text: ['The credit agreement applies.', { cite: 1, before: ' ' }],
        status: 'found',
        sources: [{ docId: ref.docId }],
      },
    });
    expect(resultValue(await repo.list('op')).map(({ envelope }) => envelope.data))
      .toContainEqual(expect.objectContaining({ command: 'ApplyDraft', state: 'succeeded' }));
    await noCatalogEffects(host, async (store) => {
      expect(await callHosted(store, { name: 'ApplyDraft', input }))
        .toMatchObject({ ok: false, error: { kind: 'notFound' } });
    }, questionId);
  }, async (options) => { input = await seedWithDocument(options); });
}, processTimeout);

test('catalog ApplyQaImport returns its operation and audits the signed-in actor', async () => {
  await withCatalogHost(async (host) => {
    const row = {
      n: 7, text: 'Who signs?', askedBy: 'Counsel', workstream: 'Legal', priority: '', status: '',
      received: '', responded: '', response: '', respondedBy: '',
    };
    const peer = createCatalogSession(host.active()!.store);
    const name = 'ApplyQaImport';
    const input = { dealId: 'Original', rows: [row] };
    expect(await peer.dispatch({ name, input: { ...input, actor: 'Forged' } }))
      .toMatchObject({ ok: false, error: { kind: 'invalid' } });
    const preview = resultValue(await peer.dispatch({ name, input }));
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    const result = resultValue(await peer.confirm(preview.receipt, { kind: 'approve' }));
    peer.dispose();
    expect(result).toMatchObject({ kind: 'action', data: { created: 1, opId: expect.any(String) } });
    const { repo } = host.active()!.backend;
    const [created] = resultValue(await repo.list('question', id(0)));
    expect(created.envelope.data).toMatchObject({ text: row.text });
    const { data } = result as { data: { opId: string } };
    expect(resultValue(await repo.audit(created.id))).toContainEqual(expect.objectContaining({
      actor, kind: 'created', opId: data.opId, recordId: created.id,
    }));
  }, (options) => seedHeaders(options, ['Project Original'], 1));
}, processTimeout);
