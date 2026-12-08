// @vitest-environment node
// #2009: every action flagged `stoppable` is stopped by its caller at the two edges: a stop that lands before it
// starts ends it without work, and a stop after it finished changes nothing and leaves the next run working. The
// stop in the middle of a call is tested with each action's own fixtures.
import { describe, expect, it } from 'vitest';
import { CATALOG } from '../fixtures/catalogEntries';
import { ApplyIssuesList, PreviewIssuesList } from '../../src/app/actions/issuesList';
import { PreviewChecklistImport } from '../../src/app/actions/checklistImport';
import { ReadChecklistImport } from '../../src/app/actions/checklistRead';
import { CheckAnswer } from '../../src/app/actions/checkAnswer';
import { DealBrief } from '../../src/app/actions/dealBrief';
import { PreviewUnresolved } from '../../src/app/actions/unresolved';
import { sha256Bytes } from '../../src/domain/checklist';
import { docIdFor } from '../../src/domain/documentId';
import type { LineRead } from '../../src/domain/listRead';
import { ok, type Result } from '../../src/domain/result';
import { largeDeal, make } from './dealKit';
import { recoveryApp } from './recoveryKit';
import { hungModel, inRequest } from './stopStandIn';

type Case = { run(): Promise<Result<unknown>>; model(replies: 'hung' | 'working'): { calls: number } };

const pasted = Array.from({ length: 300 }, (_, index) => `Provide the executed agreement for item ${index}`);
const text = pasted.join('\n');
const reading = async () => ok({ lines: pasted.map((_line, index): LineRead => ({ n: index + 1, k: 'item' })) });

/** One model call, hung until its stop or answering at once: the one a case's action reaches. */
function aiCall<T>(answer: T, hung: ReturnType<typeof hungModel>, replies: 'hung' | 'working') {
  return replies === 'hung' ? hung.call : async () => ok(answer);
}

type DealAction = (store: never, dealId: string) => Promise<Result<unknown>>;

async function dealCase(name: 'dealBrief' | 'addresses' | 'issuesList', answer: unknown, action: DealAction) {
  const made = make();
  const dealId = await largeDeal(made);
  made.store.services.docs.attach = (async (_id: string, { name: file, bytes }: { name: string; bytes: Uint8Array }) =>
    ok({ doc: file, docId: docIdFor(sha256Bytes(bytes)) })) as never;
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

const flagged = CATALOG.filter((entry) => entry.kind === 'action' && entry.stoppable).map((entry) => entry.name);

describe('every action flagged stoppable', () => {
  it('has a case here or a named test of its own', () => {
    expect(flagged.filter((name) => !(name in CASES) && !TESTED_ELSEWHERE.includes(name))).toEqual([]);
  });

  describe.each(Object.entries(CASES))('%s', (_name, build) => {
    it('ends without work when its caller had already stopped', async () => {
      const made = await build();
      const model = made.model('hung');
      const caller = new AbortController();
      caller.abort(new Error('The connection closed'));
      const result = await inRequest(caller, made.run);
      expect(result.ok).toBe(false);
      expect(model.calls).toBeLessThanOrEqual(1);
    });

    it('keeps its result when its caller stops after it finished, and runs again', async () => {
      const made = await build();
      made.model('working');
      const caller = new AbortController();
      const result = await inRequest(caller, made.run);
      caller.abort(new Error('The connection closed'));
      expect(result.ok).toBe(true);
      expect((await inRequest(new AbortController(), made.run)).ok).toBe(true);
    });
  });
});
