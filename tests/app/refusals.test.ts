// @vitest-environment node
// A table over the actions: each refusal a caller can get, with its kind and its stable reason (#1617). A caller tells
// refusals apart by these, never by reading the words. A refusal that comes from `Store.dispatch` as a conflict or as
// two open versions is typed in tests/app/draftReplyKept.test.ts and tests/app/interruptedRetry.test.ts.
import { describe, expect, it } from 'vitest';
import type { Action } from '../../src/app/action';
import { ACTIONS } from '../../src/app/actions/all';
import { AttachChatFile } from '../../src/app/actions/attachChatFile';
import { AttachSelectedFile } from '../../src/app/actions/attachSelectedFile';
import { CheckSuggestion } from '../../src/app/actions/checkSuggestion';
import { DismissSuggestion } from '../../src/app/actions/dismissSuggestion';
import { ReadSuggestions } from '../../src/app/actions/readSuggestions';
import { CheckEverything } from '../../src/app/actions/checkEverything';
import { CheckNewDocuments } from '../../src/app/actions/checkNewDocuments';
import { MakeDealMemo } from '../../src/app/actions/dealMemo';
import { RequestQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { Chats } from '../../src/app/actions/chats';
import { Chat } from '../../src/app/actions/chat';
import { CheckAnswer } from '../../src/app/actions/checkAnswer';
import { ChecklistStanding } from '../../src/app/actions/checklistStanding';
import { DealBrief } from '../../src/app/actions/dealBrief';
import { DraftAll, StopDraftAll } from '../../src/app/actions/draftAll';
import { ExportItems } from '../../src/app/actions/exportItems';
import { ExportQuestions } from '../../src/app/actions/exportQuestions';
import { LinkDocuments, SetCurrentDraft, UnlinkDocuments } from '../../src/app/actions/familyLinks';
import { ListFamilies } from '../../src/app/actions/readFamilies';
import { OpenGaps } from '../../src/app/actions/openGaps';
import {
  ApplyChecklistImport, PreviewChecklistImport, UndoChecklistImport,
} from '../../src/app/actions/checklistImport';
import { ReadChecklistImport } from '../../src/app/actions/checklistRead';
import { ReviewChecklistImport } from '../../src/app/actions/checklistReview';
import { NOT_IN_PREVIEW } from '../../src/app/actions/importParts';
import { ApplyIssuesList, PreviewIssuesList } from '../../src/app/actions/issuesList';
import { ApplyQaImport, PreviewQaImport } from '../../src/app/actions/qaImport';
import { PreviewCloseSettledQuestions, PreviewUndoLastImport } from '../../src/app/actions/qaMaintenance';
import { ApplyUnresolved, PreviewUnresolved, RetryUnresolved } from '../../src/app/actions/unresolved';
import { LIST_HAS_NO_ITEMS } from '../../src/app/commands/checklist';
import { IndexDeal } from '../../src/app/actions/indexDeal';
import { IndexingProgress } from '../../src/app/actions/indexingProgress';
import { Usage } from '../../src/app/actions/usage';
import { LocateDealFolder, MissingFolders, UseLocatedFolders } from '../../src/app/actions/locateFolders';
import { MarkItems } from '../../src/app/actions/markItems';
import { ScanDealFolder } from '../../src/app/actions/scanDealFolder';
import { LookForNewDocuments } from '../../src/app/actions/lookForNewDocuments';
import { LookUpKeyInformation } from '../../src/app/actions/lookUpKeyInformation';
import { ReadCitedPage } from '../../src/app/actions/readCitedPage';
import { ReadDocumentFile } from '../../src/app/actions/readDocumentFile';
import { ReadSheet } from '../../src/app/actions/readSheet';
import { SearchDeal } from '../../src/app/actions/searchDeal';
import { SetDealMember } from '../../src/app/commands/members';
import { mockDocId } from '../adapters/mocks';
import { History } from '../../src/app/actions/readAudit';
import { Conflicts, Deleted } from '../../src/app/actions/readRecordVersions';
import { DealStatus } from '../../src/app/actions/readStatus';
import { GetChecklistItem, ListChecklistItems, ListOfferedItems } from '../../src/app/actions/readItems';
import { GetDeal, ReadMemory } from '../../src/app/actions/readDeals';
import { RankDocuments } from '../../src/app/actions/rankDocuments';
import { GetDocument, ListDocuments } from '../../src/app/actions/readDocuments';
import { GetFinding, ListFindings } from '../../src/app/actions/readFindings';
import { GetQuestion, ListQuestions } from '../../src/app/actions/readQuestions';
import { KeepImportedLog } from '../../src/app/actions/keepImportedLog';
import { MarkQuestionsSeen } from '../../src/app/actions/markQuestionsSeen';
import { QaLogStatus } from '../../src/app/actions/qaLogStatus';
import { PlaceKeptEdit } from '../../src/app/actions/qaLogPlacement';
import { SetQaLogFolder } from '../../src/app/actions/setQaLogFolder';
import { RetryQaLog } from '../../src/app/actions/retryQaLog';
import { Model } from '../../src/app/actions/model';
import { SignIn } from '../../src/app/actions/signIn';
import { DiscardKeptText, KeepText, ReadKeptText } from '../../src/app/actions/keptText';
import { StopHost } from '../../src/app/actions/stopHost';
import { TeamFolder } from '../../src/app/actions/teamFolder';
import { CreateDeal } from '../../src/app/commands/deals';
import { dealQuestions } from '../../src/app/state';
import { Operation } from '../../src/domain/model';
import { type Failure, resultValue } from '../../src/domain/result';
import type { DocumentService } from '../../src/ports';
import { failDealLoads, largeDeal, make, QUESTIONS, refusal, twoDealsOfOneName, withTwinQuestion } from './dealKit';

type Expected = { kind: Failure['kind']; reason?: string };
type Row = {
  action: Action<any, any, any>;
  refusal: string;
  expected: Expected;
  run: () => Promise<Failure | null | undefined>;
};

/** These take only a page or nothing, and read what the app holds: none of them can refuse. */
// SearchAllDeals reports an unreadable deal beside the hits instead of refusing (#1739)
const CANNOT_REFUSE = ['ListDeals', 'AppStatus', 'ListAvailableDeals', 'SearchAllDeals', 'ListFailures', 'Calls'];

const MISSING = { kind: 'notFound' } as const;
const NOT_OFFERED = { kind: 'rejected' } as const;
const NOT_IN_PREVIEW_REFUSAL = { kind: 'rejected', reason: 'notInPreview' } as const;
/** a document service that cannot list the data room */
const NO_LIST = { list: undefined };
const NO_RANK = { rankDocuments: undefined };
const SIGNED_OUT = { kind: 'rejected', reason: 'signedOut' } as const;

/** The deal the rows share: 2,000 questions and 150 findings, built once. */
async function sharedDeal(ai: Record<string, unknown> = {}, docs: Partial<DocumentService> = {}) {
  const made = make({ ai, docs });
  const dealId = await largeDeal(made);
  const questionId = dealQuestions(made.store.get(), dealId)[0].id;
  return { made, dealId, questionId };
}

const QA_ROW = {
  n: 1, text: 'Who signs?', askedBy: 'Counsel', received: '2026-11-01', workstream: 'Legal', priority: '' as const,
  response: '', respondedBy: '', responded: '', status: '' as const,
};
const ISSUE_POINT = { n: '1', text: 'Change of control', title: 'Change of control', workstream: 'Legal' };
const REVIEWED = { destination: null };

const gone = { dealId: 'nope' };
const logForGoneDeal = { ...gone, path: 'C:/Deal/Questions.xlsx' };
const onDeal = (action: Action<any, any, any>, refusalName: string, expected: Expected,
  run: (shared: Awaited<ReturnType<typeof sharedDeal>>) => Promise<Failure | null | undefined>, ai = {},
  docs: Partial<DocumentService> = {}): Row => ({
  action, refusal: refusalName, expected, run: async () => run(await sharedDeal(ai, docs)),
});
const noDeal = (action: Action<any, any, any>, input: object): Row => ({
  action, refusal: 'a deal that is not there', expected: MISSING,
  run: async () => {
    const made = make();
    await made.store.boot();
    return refusal(await action.run(made.store, input));
  },
});

const badConversation = { conversation: 'nope' };
const badSuggestion = { ...badConversation, answerId: 'answer', questionId: 'question' };
const invalidConversation = (action: Action<any, any, any>, input: object): Row => ({
  action,
  refusal: 'an invalid conversation key',
  expected: MISSING,
  run: async () => refusal(await action.run(make().store, input)),
});

/** The rows of the document and indexing actions: a cited page, indexing, new documents, search (#1629). */
const documentRows = (): Row[] => [
  noDeal(ReadDocumentFile, { ...gone, doc: 'Escrow.pdf', docId: 'doc_escrow' }),
  noDeal(ReadSheet, { ...gone, doc: 'Escrow.xlsx', docId: 'doc_escrow' }),
  noDeal(ReadCitedPage, { ...gone, doc: 'Escrow.pdf', docId: mockDocId('nope', 'Escrow.pdf'), loc: 'p. 1' }),
  noDeal(IndexingProgress, gone),
  noDeal(Usage, { dealId: 'not there' }),
  noDeal(IndexDeal, gone),
  noDeal(LookForNewDocuments, gone),
  noDeal(ScanDealFolder, { ...gone, paths: ['D:/Room'] }),
  noDeal(MissingFolders, gone),
  noDeal(MarkItems, { ...gone, itemId: 'i_000000000000000000000000', status: 'clear' }),
  noDeal(LocateDealFolder, { ...gone, folder: 'D:/Room', path: 'E:/Room' }),
  noDeal(UseLocatedFolders, { ...gone, placements: [{ folder: 'D:/Room', local: 'E:/Room' }] }),
  noDeal(SearchDeal, { ...gone, query: 'x' }),
  onDeal(SearchDeal, 'a deal that is not the person\'s own', MISSING, async ({ made, dealId }) => {
    await made.store.dispatch(SetDealMember, { dealId, on: false }, { quiet: true });
    return refusal(await SearchDeal.run(made.store, { dealId, query: 'x' }));
  }),
  {
    action: SearchDeal, refusal: 'a deal whose load failed', expected: { kind: 'unreachable' },
    run: async () => {
      const made = make();
      await made.store.boot();
      await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
      failDealLoads(made);
      const dealId = Object.keys(made.store.get().deals)[0];
      return refusal(await SearchDeal.run(made.store, { dealId, query: 'x' }));
    },
  },
  onDeal(SearchDeal, 'a checklist that could not be read', { kind: 'failed' }, async ({ made, dealId }) =>
    refusal(await SearchDeal.run(made.store, { dealId, query: 'x' })), { checklist: async () => ({
    ok: false, error: { kind: 'failed', message: 'the checklist service is down' },
  }) }),
  {
    action: IndexDeal, refusal: 'a deal that is already ready', expected: NOT_OFFERED,
    run: async () => {
      const made = make();
      await made.store.boot();
      // a deal with no folders is ready when created
      await made.store.dispatch(CreateDeal, { name: 'Ready', folders: [] });
      const dealId = Object.keys(made.store.get().deals)[0];
      return refusal(await IndexDeal.run(made.store, { dealId }));
    },
  },
  onDeal(LookForNewDocuments, 'nothing could be looked at', NOT_OFFERED, async ({ made, dealId }) => {
    made.store.services.docs = { ...made.store.services.docs, freshen: undefined };
    return refusal(await LookForNewDocuments.run(made.store, { dealId }));
  }),
];

const FAMILY_WRITES: [Action<any, any, any>, object][] = [
  [LinkDocuments, { docs: ['d1', 'd2'] }],
  [UnlinkDocuments, { docs: ['d1'] }],
  [SetCurrentDraft, { doc: 'd1' }],
];

const familyWriteRows = (): Row[] => FAMILY_WRITES.flatMap(([action, input]) => [
  noDeal(action, { deal: 'nope', ...input }),
  onDeal(action, 'a backend that does not list draft families', NOT_OFFERED, async ({ made, dealId }) =>
    refusal(await action.run(made.store, { deal: dealId, ...input }))),
]);

const settingsRows = (): Row[] => [
  {
    action: SignIn, refusal: 'no sign-in operation selected', expected: { kind: 'invalid' },
    run: async () => refusal(await SignIn.run(make().store, {})),
  },
  {
    action: StopHost, refusal: 'direct catalog dispatch instead of the CLI lifecycle method',
    expected: { kind: 'rejected', reason: 'unavailable' },
    run: async () => refusal(await StopHost.run(make().store, {})),
  },
  {
    action: KeepText, refusal: 'empty text', expected: { kind: 'invalid' },
    run: async () => refusal(await KeepText.run(make().store, { target: 'deal:new', text: '' })),
  },
  {
    action: ReadKeptText, refusal: 'a target nobody kept', expected: { kind: 'notFound' },
    run: async () => refusal(await ReadKeptText.run(make().store, { target: 'deal:new' })),
  },
  {
    action: DiscardKeptText, refusal: 'a target nobody kept', expected: { kind: 'notFound' },
    run: async () => refusal(await DiscardKeptText.run(make().store, { target: 'deal:new' })),
  },
  {
    action: TeamFolder, refusal: 'a backend without a shared folder service', expected: MISSING,
    run: async () => refusal(await TeamFolder.run(make().store, {})),
  },
  {
    action: Model, refusal: 'an unknown model ID', expected: { kind: 'invalid' },
    run: async () => {
      const { store } = make();
      await store.boot();
      return refusal(await Model.run(store, { model: 'unknown-model' }));
    },
  },
];

const rows = (): Row[] => {
  const noReadDeal = (action: Action<any, any, any>, input: object = {}) => noDeal(action, { deal: 'nope', ...input });
  return [
    ...settingsRows(),
    noReadDeal(GetDeal),
    noReadDeal(ReadMemory),
    onDeal(ReadMemory, 'a memory topic that is not there', { kind: 'notFound', reason: 'memoryTopic' },
      async ({ made, dealId }) => refusal(await ReadMemory.run(made.store, { deal: dealId, topic: 'nope' }))),
    noReadDeal(ListQuestions),
    noReadDeal(GetQuestion, { question: '1' }),
    noReadDeal(ListFindings),
    noReadDeal(GetFinding, { finding: 'f' }),
    noReadDeal(ListChecklistItems),
    noReadDeal(GetChecklistItem, { item: 'i' }),
    noReadDeal(ListOfferedItems),
    noReadDeal(History, { kind: 'question', record: '1' }),
    noReadDeal(Conflicts),
    noReadDeal(Deleted),
    noReadDeal(DealStatus),
    noReadDeal(ListDocuments),
    noReadDeal(RankDocuments, { query: 'q' }),
    onDeal(RankDocuments, 'a backend that does not rank documents', NOT_OFFERED, async ({ made, dealId }) =>
      refusal(await RankDocuments.run(made.store, { deal: dealId, query: 'q' })), NO_RANK),
    noReadDeal(GetDocument, { document: 'd' }),
    noReadDeal(ListFamilies),
    onDeal(ListFamilies, 'a backend that does not list draft families', NOT_OFFERED, async ({ made, dealId }) =>
      refusal(await ListFamilies.run(made.store, { deal: dealId }))),
    ...familyWriteRows(),
    onDeal(ListDocuments, 'a backend that does not list documents', NOT_OFFERED, async ({ made, dealId }) =>
      refusal(await ListDocuments.run(made.store, { deal: dealId })), {}, NO_LIST),
    onDeal(GetDocument, 'a backend that does not list documents', NOT_OFFERED, async ({ made, dealId }) =>
      refusal(await GetDocument.run(made.store, { deal: dealId, document: 'd' })), {}, NO_LIST),
    onDeal(GetQuestion, 'a question number that is not there', MISSING, async ({ made, dealId }) =>
      refusal(await GetQuestion.run(made.store, { deal: dealId, question: String(QUESTIONS + 1) }))),
    onDeal(GetQuestion, 'two questions with one number', NOT_OFFERED, async ({ made, dealId }) => {
      const { again } = await withTwinQuestion(made, dealId, 6);
      return refusal(await GetQuestion.run(again.store, { deal: dealId, question: '7' }));
    }),
    {
      action: GetDeal, refusal: 'a deal name instead of its ID', expected: MISSING,
      run: async () => {
        const made = make();
        const { name } = await twoDealsOfOneName(made);
        return refusal(await GetDeal.run(made.store, { deal: name }));
      },
    },
    {
      action: ListQuestions, refusal: 'a deal whose load failed', expected: { kind: 'unreachable' },
      run: async () => {
        const made = make();
        await made.store.boot();
        await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
        failDealLoads(made);
        return refusal(await ListQuestions.run(made.store, { deal: Object.keys(made.store.get().deals)[0] }));
      },
    },
    noDeal(CheckEverything, gone),
    noDeal(CheckNewDocuments, gone),
    noDeal(MakeDealMemo, { ...gone, to: '/memo.pdf' }),
    noDeal(DealBrief, gone),
    noDeal(OpenGaps, gone),
    noDeal(ChecklistStanding, gone),
    noDeal(Chat, { ...gone, message: 'Who signs?' }),
    noDeal(Chats, { deal: gone.dealId }),
    noDeal(CheckAnswer, { ...gone, question: 'Who signs?', answer: 'The CEO' }),
    noDeal(DraftAll, gone),
    onDeal(StopDraftAll, 'no batch is running', { kind: 'notFound' }, async ({ made, dealId }) =>
      refusal(await StopDraftAll.run(made.store, { dealId }))),
    ...documentRows(),
    invalidConversation(CheckSuggestion, badSuggestion),
    invalidConversation(DismissSuggestion, badSuggestion),
    invalidConversation(ReadSuggestions, badConversation),
    {
      action: AttachSelectedFile, refusal: 'no staged file', expected: { kind: 'invalid' },
      run: async () => refusal(await AttachSelectedFile.run(make().store, { dealId: 'deal' })),
    },
    {
      action: AttachChatFile, refusal: 'no staged file', expected: { kind: 'invalid' },
      run: async () => refusal(await AttachChatFile.run(make().store, { dealId: 'deal' })),
    },
    noDeal(PreviewQaImport, { ...gone, rows: [QA_ROW] }),
    noDeal(ApplyQaImport, { ...gone, rows: [QA_ROW] }),
    noDeal(PreviewCloseSettledQuestions, gone),
    noDeal(PreviewUndoLastImport, gone),
    noDeal(PreviewIssuesList, { ...gone, text: 'Change of control' }),
    noDeal(ApplyIssuesList, { ...gone, doc: { doc: 'List.txt', docId: 'doc' }, points: [ISSUE_POINT] }),
    noDeal(PreviewUnresolved, gone),
    noDeal(RetryUnresolved, { ...gone, points: [], keys: ['i:x'] }),
    noDeal(ApplyUnresolved, { ...gone, points: [{ key: 'i:x', text: 'Who signs?' }], links: [] }),
    onDeal(PreviewChecklistImport, 'reading a list is not offered', NOT_OFFERED, async ({ made }) =>
      refusal(await PreviewChecklistImport.run(made.store, { layer: 'broad', text: 'Audited accounts' })),
      { readList: undefined }),
    onDeal(ReadChecklistImport, 'reading a list is not offered', NOT_OFFERED, async ({ made }) =>
      refusal(await ReadChecklistImport.run(made.store, { text: 'Audited accounts' })), { readList: undefined }),
    onDeal(ReviewChecklistImport, 'a selection of an already placed item', NOT_OFFERED, async ({ made }) =>
      refusal(await ReviewChecklistImport.run(made.store, {
        layer: 'broad', reading: { source: { kind: 'paste', text: 'Audited accounts' }, reads: [{ n: 1, k: 'item' }] },
        bringIn: [1], askSame: true, askReword: true,
      }))),
    onDeal(ApplyChecklistImport, 'a position the preview did not return', NOT_IN_PREVIEW_REFUSAL, async ({ made }) => {
      const refused = refusal(await ApplyChecklistImport.run(made.store, {
        layer: 'broad', items: [{ text: 'Audited accounts' }], file: '', remove: [3], revisions: REVIEWED,
      }));
      expect(refused?.message).toBe(NOT_IN_PREVIEW);
      return refused;
    }),
    onDeal(UndoChecklistImport, 'an operation that is not there', NOT_OFFERED, async ({ made }) =>
      refusal(await UndoChecklistImport.run(made.store, { handle: 'op_none' }))),
    onDeal(ApplyChecklistImport, 'a list of no items', NOT_OFFERED, async ({ made }) => {
      const refused = refusal(await ApplyChecklistImport.run(made.store, {
        layer: 'broad', items: [], file: '', revisions: REVIEWED,
      }));
      expect(refused?.message).toBe(LIST_HAS_NO_ITEMS);
      return refused;
    }),
    noDeal(ExportQuestions, { ...gone, to: '/questions.csv' }),
    {
      action: ExportItems, refusal: 'a checklist list that is not there', expected: MISSING,
      run: async () => {
        const made = make();
        await made.store.boot();
        return refusal(await ExportItems.run(made.store, { layer: 'sector', name: 'No such list', to: '/items.csv' }));
      },
    },
    noDeal(RetryQaLog, gone),
    noDeal(MarkQuestionsSeen, { dealId: `d_${'0'.repeat(26)}`, questions: [`q_${'0'.repeat(26)}`] }),
    noDeal(KeepImportedLog, logForGoneDeal),
    noDeal(QaLogStatus, { deal: gone.dealId }),
    noDeal(PlaceKeptEdit, { ...gone, choices: [{ file: 'Retained.xlsx', hash: 'saved-edit', row: 'new' }] }),
    noDeal(SetQaLogFolder, { ...gone, dealId: `d_${'0'.repeat(26)}`, folder: 'C:/Deal' }),
    onDeal(ExportQuestions, 'no question matches the filter', NOT_OFFERED, async ({ made, dealId }) =>
      refusal(await ExportQuestions.run(made.store, { dealId, to: '/questions.csv', from: 'Nobody' }))),
    {
      action: RequestQuestionDraft, refusal: 'a deal that is not there', expected: MISSING,
      run: async () => {
        const made = make();
        await made.store.boot();
        const input = { dealId: made.store.services.ids.next('d'), questionId: made.store.services.ids.next('q') };
        return refusal(await RequestQuestionDraft.run(made.store, input));
      },
    },
    noDeal(LookUpKeyInformation, { dealId: 'd_01HXXXXXXXXXXXXXXXXV000001' }),
    onDeal(RequestQuestionDraft, 'a question of another deal', MISSING, async ({ made, dealId, questionId }) => {
      const other = await largeDeal(made, 'Other');
      expect(other).not.toBe(dealId);
      return refusal(await RequestQuestionDraft.run(made.store, { dealId: other, questionId }));
    }),
    onDeal(CheckEverything, 'checking is not offered', { kind: 'rejected', reason: 'unavailable' },
      async ({ made, dealId }) => refusal(await CheckEverything.run(made.store, { dealId })), { checkAll: undefined }),
    onDeal(CheckNewDocuments, 'checking is not offered', { kind: 'rejected', reason: 'unavailable' },
      async ({ made, dealId }) => refusal(await CheckNewDocuments.run(made.store, { dealId })),
      { firstPass: undefined }),
    onDeal(CheckNewDocuments, 'a check already running', { kind: 'rejected', reason: 'busy' },
      async ({ made, dealId }) => {
        const first = CheckNewDocuments.run(made.store, { dealId });
        const second = refusal(await CheckNewDocuments.run(made.store, { dealId }));
        await first;
        return second;
      }, { firstPass: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { ok: true, value: { written: [], gaps: [], unsettled: [], marked: [] } };
      } }),
    onDeal(CheckEverything, 'a first pass already running', { kind: 'rejected', reason: 'busy' },
      async ({ made, dealId }) => {
        const first = CheckNewDocuments.run(made.store, { dealId });
        const second = refusal(await CheckEverything.run(made.store, { dealId }));
        await first;
        return second;
      }, { firstPass: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { ok: true, value: { written: [], gaps: [], unsettled: [], marked: [] } };
      } }),
    onDeal(ChecklistStanding, 'the checklist is not offered', NOT_OFFERED, async ({ made, dealId }) =>
      refusal(await ChecklistStanding.run(made.store, { dealId })), { checklist: undefined }),
    onDeal(CheckAnswer, 'checking an answer is not offered', NOT_OFFERED, async ({ made, dealId }) =>
      refusal(await CheckAnswer.run(made.store, { dealId, question: 'Q', answer: 'A' })), { addresses: undefined }),
    onDeal(CheckEverything, 'a check already running', { kind: 'rejected', reason: 'busy' },
      async ({ made, dealId }) => {
        const first = CheckEverything.run(made.store, { dealId });
        const second = refusal(await CheckEverything.run(made.store, { dealId }));
        await first;
        return second;
      }),
    onDeal(RequestQuestionDraft, 'nobody signed in', SIGNED_OUT, async ({ made, dealId, questionId }) => {
      (made.store as any).set({ ...made.store.get(), signin: { out: true, sso: true, apiKey: false } });
      return refusal(await RequestQuestionDraft.run(made.store, { dealId, questionId }));
    }),
  ];
};

describe('the refusals of the actions', () => {
  it.each(rows().map((row) => [row.action.name, row.refusal, row] as const))(
    '%s: %s',
    async (_name, _what, row) => {
      const failure = await row.run();
      expect(failure).toMatchObject(row.expected);
      expect(failure?.message.length).toBeGreaterThan(0);
      if (!row.expected.reason) expect(failure).not.toHaveProperty('reason');
    },
  );

  it('has a row for every action', () => {
    const named = new Set(rows().map((row) => row.action.name));
    const missing = ACTIONS.map(({ name }) => name).filter((name) => !named.has(name) && !CANNOT_REFUSE.includes(name));
    expect(missing).toEqual([]);
  });

  it('refuses a retry of an interrupted change while nobody is signed in', async () => {
    const { made, dealId, questionId } = await sharedDeal();
    const state = made.store.get();
    const op = Operation.parse({
      id: made.store.services.ids.next('op'), command: 'RequestDraft', dealId,
      state: 'interrupted', input: { dealId, questionId },
      startedAt: made.store.services.clock.now(), targets: [questionId],
    });
    resultValue(await made.store.services.repo.transaction({
      writes: [{ kind: 'op', id: op.id, data: op, expectedRev: null }],
    }));
    (made.store as any).set({
      ...state, ops: { ...state.ops, [op.id]: op }, signin: { out: true, sso: true, apiKey: false },
    });
    expect(refusal((await made.store.retryOp(op.id)) as any)).toMatchObject({ kind: 'rejected', reason: 'signedOut' });
  });

  it('is built on a deal of 2,000 questions', async () => {
    const { made, dealId } = await sharedDeal();
    expect(dealQuestions(made.store.get(), dealId).length).toBeGreaterThanOrEqual(QUESTIONS);
  });
});
