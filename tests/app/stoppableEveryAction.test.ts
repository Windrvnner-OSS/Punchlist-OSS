import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// #2009: every action flagged `stoppable` is stopped by its caller at the two edges: a stop that lands before it
// starts ends it with the stopped result and no model call, and a stop after it finished changes nothing and leaves
// the next run working. Which actions are stoppable is checked against an inventory of the AI port's model paths. The
// stop in the middle of a call is tested with each action's own fixtures.
import { expectOk } from '../expectOk';
import { describe, expect, it, vi } from 'vitest';
import { CATALOG } from '../fixtures/catalogEntries';
import { ACTIONS } from '../../src/app/actions/all';
import { ApplyIssuesList, PreviewIssuesList } from '../../src/app/actions/issuesList';
import { PreviewChecklistImport } from '../../src/app/actions/checklistImport';
import { ReadChecklistImport } from '../../src/app/actions/checklistRead';
import { CheckAnswer } from '../../src/app/actions/checkAnswer';
import { CheckNewDocuments } from '../../src/app/actions/checkNewDocuments';
import { DealBrief } from '../../src/app/actions/dealBrief';
import { PreviewUnresolved } from '../../src/app/actions/unresolved';
import { sha256 } from '../../src/domain/sha256';
import { docIdFor } from '../../src/domain/documentId';
import type { LineRead } from '../../src/domain/listRead';
import { ok, type Result } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { largeDeal, make } from './dealKit';
import { recoveryApp } from './recoveryKit';
import { hungModel, inRequest } from './stopStandIn';

vi.setConfig(processDeadlines('testTimeout'));

type Case = { run(): Promise<Result<unknown>>; model(replies: 'hung' | 'working'): { calls: number } };

const pasted = Array.from({ length: 300 }, (_, index) => `Provide the executed agreement for item ${index}`);
const text = pasted.join('\n');
const reading = async () => ok({ lines: pasted.map((_line, index): LineRead => ({ n: index + 1, k: 'item' })) });

/** One model call, hung until its stop or answering at once: the one a case's action reaches. */
function aiCall<T>(answer: T, hung: ReturnType<typeof hungModel>, replies: 'hung' | 'working') {
  return replies === 'hung' ? hung.call : async () => ok(answer);
}

type DealAction = (store: never, dealId: string) => Promise<Result<unknown>>;

type DealCaseName = 'dealBrief' | 'addresses' | 'issuesList' | 'firstPass';

async function dealCase(name: DealCaseName, answer: unknown, action: DealAction) {
  const made = make();
  const dealId = await largeDeal(made);
  made.store.services.docs.attach = (async (_id: string, { name: file, bytes }: { name: string; bytes: Uint8Array }) =>
    ok({ doc: file, docId: docIdFor(sha256(bytes)) })) as never;
  const hung = hungModel();
  const built: Case = {
    run: () => action(made.store as never, dealId),
    model(replies) {
      (made.store.services.ai as unknown as Record<string, unknown>)[name] = aiCall(answer, hung, replies);
      return hung;
    },
  };
  return built;
}

async function checklistCase(run: (store: ReturnType<typeof recoveryApp>['store']) => Promise<Result<unknown>>) {
  const { store } = recoveryApp();
  await store.boot();
  const hung = hungModel();
  const built: Case = {
    run: () => run(store),
    model(replies) {
      store.services.ai.readList = (replies === 'hung' ? hung.call : reading) as never;
      store.services.ai.sameMeaning = async () => ok({ pairs: [] });
      return hung;
    },
  };
  return built;
}

const point = { n: '1', title: 'Sponsor point', workstream: 'Legal', text: 'The sponsor asks for a bond.' };
const CASES: Record<string, () => Promise<Case>> = {
  DealBrief: () => dealCase('dealBrief', { paragraphs: [] }, (store, dealId) => DealBrief.run(store, { dealId })),
  CheckNewDocuments: () => dealCase('firstPass', { written: [], gaps: [], unsettled: [], marked: [] },
    (store, dealId) => CheckNewDocuments.run(store, { dealId })),
  CheckAnswer: () => dealCase('addresses', { verdict: 'yes', why: 'It does.' },
    (store, dealId) => CheckAnswer.run(store, { dealId, question: 'Q?', answer: 'A.' })),
  PreviewIssuesList: () => dealCase('issuesList', { points: [point] },
    (store, dealId) => PreviewIssuesList.run(store, { dealId, text: 'the pasted list' })),
  ApplyIssuesList: () => dealCase('issuesList', { points: [point] },
    (store, dealId) => ApplyIssuesList.run(store, { dealId, text: 'the pasted list' })),
  ReadChecklistImport: () => checklistCase((store) => ReadChecklistImport.run(store, { text })),
  PreviewChecklistImport: () => checklistCase((store) => PreviewChecklistImport.run(store, { layer: 'broad', text })),
  PreviewUnresolved: async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const hung = hungModel();
    made.store.services.ai.askedAlready = async () => ok(null);
    return {
      run: () => PreviewUnresolved.run(made.store, { dealId }),
      model(replies) {
        const phrase = async ({ items }: { items: { what: string }[] }) =>
          ok(items.map(({ what }) => `Please provide ${what}`));
        made.store.services.ai.phrase = (replies === 'hung' ? hung.call : phrase) as never;
        return hung;
      },
    };
  },
};

// each of these runs with its own fixtures (and a stop in the middle of a call) in its own test file
const TESTED_ELSEWHERE = [
  'MakeDealMemo', 'CheckSuggestion', 'ReviewChecklistImport', 'RetryUnresolved', 'PreviewQaImport', 'ApplyQaImport',
  'CheckEverything', 'IndexDeal', 'LookForNewDocuments', 'DraftAll',
];

/**
 * How each method of the AI port is stopped, classified per method apart from the `stoppable` flags (#2009): by the
 * request of the public actions that wait on it, by a waiting chat (through `ai.stop`), only by `stop host` (command
 * effects and background work, by decision), or not at all because it makes no model call. A new method of the port
 * does not type-check here until it is classified.
 */
type StoppedBy =
  | { by: 'its request'; actions: string[] }
  | { by: 'a waiting chat'; actions: string[] }
  | { by: 'stop host'; what: string }
  | { by: 'no model call' };
const NO_MODEL: StoppedBy = { by: 'no model call' };
const MODEL_PATHS = {
  usageLog: [NO_MODEL],
  callLog: [NO_MODEL],
  rankDocuments: [NO_MODEL],
  research: [NO_MODEL],
  stop: [NO_MODEL],
  gaps: [NO_MODEL],
  checked: [NO_MODEL],
  progress: [NO_MODEL],
  checklist: [NO_MODEL],
  answer: [{ by: 'a waiting chat', actions: ['Chat'] }],
  suggestQuestion: [{ by: 'stop host', what: 'the suggested question after a chat answer' }],
  keyInformation: [{ by: 'stop host', what: 'the key-information look up, a command effect' }],
  reassess: [{ by: 'stop host', what: 'a reassessment, a command effect' }],
  responses: [{ by: 'stop host', what: 'hearing Q&A responses, background work' }],
  draft: [
    { by: 'its request', actions: ['DraftAll'] }, { by: 'stop host', what: 'a question draft, a command effect' },
  ],
  checkAll: [{ by: 'its request', actions: ['CheckEverything'] }, { by: 'stop host', what: 'the background round' }],
  firstPass: [{ by: 'its request', actions: ['CheckNewDocuments'] }, { by: 'stop host', what: 'the background round' }],
  dealBrief: [{ by: 'its request', actions: ['DealBrief'] }],
  memo: [{ by: 'its request', actions: ['MakeDealMemo'] }],
  addresses: [{ by: 'its request', actions: ['CheckAnswer', 'CheckSuggestion'] }],
  askedAlready: [{ by: 'its request', actions: ['PreviewUnresolved', 'RetryUnresolved'] }],
  phrase: [{ by: 'its request', actions: ['PreviewUnresolved', 'RetryUnresolved'] }],
  layout: [{ by: 'its request', actions: ['PreviewQaImport', 'ApplyQaImport'] }],
  readList: [{ by: 'its request', actions: ['ReadChecklistImport', 'PreviewChecklistImport'] }],
  reword: [{ by: 'its request', actions: ['PreviewChecklistImport', 'ReviewChecklistImport'] }],
  matchWorkstreams: [{ by: 'its request', actions: ['PreviewChecklistImport', 'ReviewChecklistImport'] }],
  sameMeaning: [{ by: 'its request', actions: ['PreviewChecklistImport', 'ReviewChecklistImport'] }],
  issuesList: [{ by: 'its request', actions: ['PreviewIssuesList', 'ApplyIssuesList'] }],
} satisfies Record<Exclude<keyof AiService, 'jobs'>, StoppedBy[]>;

/** The public actions that wait on a model call and end with their request, by the inventory above. */
const waitingOnTheModel = [...new Set(Object.values(MODEL_PATHS).flat()
  .flatMap((path) => (path.by === 'its request' ? path.actions : [])))];

// these wait on index runs and folder looks, not on a model call; each has its own test file
const WAITING_ON_INDEXING = ['IndexDeal', 'LookForNewDocuments'];

const STOPPED = { ok: false, error: { kind: 'failed', reason: 'stopped', message: 'The connection closed' } };

const flagged = CATALOG.filter((entry) => entry.kind === 'action' && entry.stoppable).map((entry) => entry.name);

describe('every action flagged stoppable', () => {
  it('includes every public action the model inventory says ends with its request, and no other', () => {
    expect(waitingOnTheModel.filter((name) => !flagged.includes(name))).toEqual([]);
    expect(flagged.filter((name) => !waitingOnTheModel.includes(name) && !WAITING_ON_INDEXING.includes(name)))
      .toEqual([]);
  });

  it('has a case here or a named test of its own', () => {
    expect(flagged.filter((name) => !(name in CASES) && !TESTED_ELSEWHERE.includes(name))).toEqual([]);
  });

  it.each(flagged)('%s is not admitted once its caller stopped: no model call, the stopped result', async (name) => {
    const made = make();
    await largeDeal(made);
    const calls: string[] = [];
    // every method of the AI port records that it was reached
    made.store.services.ai = new Proxy(made.store.services.ai, {
      get: (target, method) => (...args: unknown[]) => {
        calls.push(String(method));
        return (target as unknown as Record<string, (...a: unknown[]) => unknown>)[String(method)]?.(...args);
      },
    });
    type Runs = { runParsed(store: unknown, input: unknown, mode: 'hosted'): Promise<Result<unknown>> };
    const action = ACTIONS.find((entry) => entry.name === name) as unknown as Runs;
    const caller = new AbortController();
    caller.abort(new Error('The connection closed'));
    const result = await inRequest(caller, () => action.runParsed(made.store, {} as never, 'hosted'));
    expect(result).toEqual(STOPPED);
    expect(calls).toEqual([]);
  });

  describe.each(Object.entries(CASES))('%s', (_name: string, build: () => Promise<Case>) => {
    it('ends without work when its caller had already stopped', async () => {
      const made = await build();
      const model = made.model('hung');
      const caller = new AbortController();
      caller.abort(new Error('The connection closed'));
      const result = await inRequest(caller, made.run);
      expect(result).toEqual(STOPPED);
      expect(model.calls).toBe(0);
    });

    it('keeps its result when its caller stops after it finished, and runs again', async () => {
      const made = await build();
      made.model('working');
      const caller = new AbortController();
      const result = await inRequest(caller, made.run);
      caller.abort(new Error('The connection closed'));
      expectOk(result);
      expectOk(await inRequest(new AbortController(), made.run));
    });
  });
});
