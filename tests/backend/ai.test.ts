// @vitest-environment node
import { fenced, fencedPattern } from './fence';
import { ATTACHED, roomPath } from '../../src/backend/roomPath';
import { modelThreadSchema } from '../../src/ports/modelThread';
import { describe, it, expect, vi } from 'vitest';

const describing = vi.hoisted(() => ({
  tries: 3, rest: 60_000, keywords: 30, atOnce: 4, heard: 50, arrivals: 100,
  riskWords: 200, summaryWords: 170, riskTitleWords: 12, whyWords: 20, historyTurns: 6,
}));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = {
    ...actual.control.limits,
    get describeTries() { return describing.tries; },
    get keywordsKept() { return describing.keywords; },
    get describeAtOnce() { return describing.atOnce; },
    get heardBatch() { return describing.heard; },
    get arrivals() { return describing.arrivals; },
    get whyWords() { return describing.whyWords; },
    get historyTurns() { return describing.historyTurns; },
  };
  const timings = { ...actual.control.timings, get describeRest() { return describing.rest; } };
  const memo = {
    ...actual.control.memo,
    get riskWords() { return describing.riskWords; },
    get summaryWords() { return describing.summaryWords; },
    get riskTitleWords() { return describing.riskTitleWords; },
  };
  return { ...actual, control: { ...actual.control, limits, timings, memo } };
});
import { nodeAi, type AiDocs, type AiOptions, type Checklist, type UsageEntry } from '../../src/backend/ai';
import { StandInService, type ConverseInput } from '../../src/backend/service';
import { StoreKeeper, fromStoreName } from '../../src/backend/storeKeeper';
import { memRepo, refuse, quota, type MemRepo } from '../adapters/memRepo';
import type { Repository } from '../../src/ports';
import { Finding, WORKSTREAMS } from '../../src/domain/model';
import { memoContent } from '../../src/domain/memo';
import { memoDocument } from '../../src/domain/memoDoc';
import { libreOfficeConverter } from '../../src/backend/convert';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { hasOffice, soffice } from './officePrerequisites';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { scaleMemoInput } from '../fixtures/memoScale';
import type { DocRecord } from '../../src/backend/documents';
import type { Folder } from '../../src/backend/logRepository';
import { signedOut } from '../../src/backend/signInToken';
import { SERVICE } from '../../src/control';
import { tokensOf, tooLong } from '../../src/backend/limits';
import {
  qid, LISTED_ID, listedIds, itemsIn, queriedIn, affectedAs, affectedMatching, clauseChanges, wasLines,
  agentReads, agentFinds, isAgentAsk, type Flags,
  expectAskedAgainNaming,
} from './reviewKit';

class Mem implements Folder { files = new Map<string, string>(); list() { return [...this.files.keys()]; } size(n: string) { return this.files.get(n)?.length ?? -1; } read(n: string) { return this.files.get(n) ?? null; } append(n: string, t: string) { this.files.set(n, (this.files.get(n) ?? '') + t); } write(n: string, t: string) { this.files.set(n, t); } }
import { wordIndex as makeIndex, countWords, type WordIndex } from '../../src/backend/wordIndex';
const doc = (n: number, name: string, extra: Partial<DocRecord> = {}): DocRecord => ({ docId: `doc_${String(n).padStart(24, '0')}`, hash: 'h', name, folder: 'vdr', rel: name, size: 1, ...(/\.xlsx$/.test(name) ? {} : { pages: 40 }), ...extra });
const FA = doc(1, 'Credit Agreement.pdf', { summary: 'Senior credit agreement between the borrower and the lenders.', keywords: ['lock-up', 'distribution', 'covenant'] });
const TS = doc(2, 'Term sheet (signed).pdf', { pages: 12, summary: 'Signed term sheet.', keywords: ['lock-up', 'margin'] });
const IM = doc(3, 'Information memorandum.pdf', { summary: 'Overview of the project.', keywords: ['capacity', 'sponsor'] });
const MODEL = doc(4, 'Model v12.xlsx', { summary: 'Base case model.', keywords: ['dscr', 'debt'] });
const SIDE = doc(5, 'Side letter.pdf', { pages: 4, summary: 'Side letter on step-in rights.', keywords: ['step-in'] });
const MINUTES = doc(6, 'Board minutes March.pdf', { pages: 6, summary: 'Board minutes approving the hedging strategy.', keywords: ['hedging', 'swap'] });
const OTHER = doc(7, 'Wingtip credit agreement.pdf', { summary: 'Credit agreement for another deal.', keywords: ['lock-up'] });
type Call = { model: string; system?: string; prompt: string; files: { id: string; name: string; text: string }[] };
/** the id a prompt gave a document, 'doc_?' for one it did not list */
const tag = (c: Call, d: DocRecord) => {
  const name = d.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^(${LISTED_ID}): (?:.*/)?${name}`, 'm').exec(c.prompt)?.[1] ?? 'doc_?';
};
/** what a retry adds to the prompt when a reply named ids it was not given (#1665) */
const NAMED_UNGIVEN = (...ids: string[]) =>
  `\n\nYour last reply named ${ids.map((id) => `"${id}"`).join(', ')}, which you were not given. `
  + 'Name only ids you were given.';
/** the citations of documents the call listed: one it did not list would fail the reply (#1162) */
const listedOnly = <T extends { doc: string }>(sources: T[]) => sources.filter((x) => x.doc !== 'doc_?');
const sentNames = (c: Call) => c.files.map((f) => fromStoreName(f.name)!.name).sort();
/** the documents a read lists, by path, in the order it gives them */
const readOrder = (c: Call) =>
  [...c.prompt.matchAll(new RegExp(`^${LISTED_ID}: (.+?)(?: \\(\\d+ pages\\))?$`, 'gm'))].map((m) => m[1]);
let t = 0; const clock = () => new Date(Date.UTC(2026, 10, 10, 9, 0, 0, t++)).toISOString();

/** the synonyms library in these tests: with no checklist its groups stand in for items, so these documents are core (core.ts) */
const TEST_LIBRARY = [['credit agreement', 'loan agreement'], ['term sheet', 'summary of terms'], ['information memorandum', 'offering memorandum'], ['financial model', 'base case model'], ['core document', 'key document']];
/** what the fast model says is core in these tests, most important first: judged from the name alone, as it would be */
const isCoreAsk = (c: { prompt: string }) => c.prompt.includes('Which are the core documents');
const isFixAsk = (c: { prompt: string }) => c.prompt.includes('It cannot be read as written');
const isAffectsAsk = (c: { prompt: string }) => c.prompt.includes('Which of them could the new documents change?');
const isVerifyAsk = (c: { prompt: string }) => c.prompt.includes('does it still stand as written?') || c.prompt.includes('does it stay closed?');
const isDescribeAsk = (c: { prompt: string }) => c.prompt.startsWith('Describe the document ');
const isHearAsk = (c: { prompt: string }) => c.prompt.includes('Which findings could a response change?');
/** a turn of the chat agent's main session (agent.ts), as opposed to a call that reads documents */
const isTurn = (c: { system?: string }) => !!c.system?.includes('You work in turns');
/** what a test's script says, as the main session's answer: the same words and citations, tagged by the main session's own list; no "need", which only the search helper's reading has */
const asAnswer = (r: unknown) => { if (!r || typeof r !== 'object' || Array.isArray(r)) return r; const { need: _n, ...rest } = r as Record<string, unknown>; return rest; };

/**
 * `calls` are the questions put to the model. `coreCalls` catch any ask about which documents are core: there should be none, as core.ts works them out.
 * `fixCalls` are the asks to send an unreadable reply again as valid JSON, answered by
 * `fix`: unless a test gives one, the stand-in has nothing better to say. `affectCalls` ask which findings and items new
 * documents could change (answered by `affects`; by default the stand-in cannot say, so the keyword match decides), and
 * `verifyCalls` ask whether a finding still stands (answered by `verify`; by default it does). `hearCalls` ask which
 * findings some responses could change (answered by `hears`; by default none). With `describes`, documents that are read
 * are described and the description kept (`describeCalls`, answered by `describe`); without it, as in most tests, none is.
 * Failed tries are then counted on the record; with `describes: 'here'` there is nowhere shared to count them.
 * `usage` is what each run reported of its calls. With `talks`, the service keeps conversations.
 */
type Reply = (c: Call, n: number) => unknown;
type SetupMore = Partial<AiOptions> & {
  agent?: Reply;
  flags?: Flags;
  turn?: Reply;
  fix?: Reply;
  affects?: Reply;
  verify?: Reply;
  hears?: Reply;
  pickFor?: Reply;
  query?: Reply;
  fill?: Reply;
  describes?: boolean | 'here';
  describe?: Reply;
  wordIndex?: WordIndex;
  changes?: AiDocs['changes'];
  pageText?: AiDocs['pageText'];
  talks?: boolean;
};
function setup(
  script: Reply,
  recs: Record<string, DocRecord[]> = { d1: [FA, TS, IM, MODEL, SIDE, MINUTES], d2: [OTHER] },
  more: SetupMore = {},
) {
  const calls: Call[] = [];
  const coreCalls: Call[] = [];
  const fixCalls: Call[] = [];
  const affectCalls: Call[] = [];
  const verifyCalls: Call[] = [];
  const hearCalls: Call[] = [];
  const describeCalls: Call[] = [];
  const turns: Call[] = [];
  const agentCalls: Call[] = [];
  const usage: UsageEntry[] = [];
  const {
    flags,
    agent = agentReads(recs, flags),
    turn,
    fix = () => '{}',
    affects = () => 'I cannot say',
    verify = () => ({ stands: true }),
    hears = () => ({ affected: [] }),
    describes = false,
    describe = (c: Call) => ({
      summary: `This is ${/Describe the document (.*)\.\n/.exec(c.prompt)![1]}.`,
      keywords: ['described'],
    }),
    wordIndex,
    changes,
    pageText,
    talks = false,
    ...options
  } = more;
  /** Records the ask under its kind and returns that kind's scripted reply; the kinds are checked in this order. */
  const routeAsk = (call: Call): unknown => {
    if (isAgentAsk(call)) {
      agentCalls.push(call);
      return agent(call, agentCalls.length);
    }
    if (isFixAsk(call)) {
      fixCalls.push(call);
      return fix(call, fixCalls.length);
    }
    if (isDescribeAsk(call)) {
      describeCalls.push(call);
      return describe(call, describeCalls.length);
    }
    if (isHearAsk(call)) {
      hearCalls.push(call);
      return hears(call, hearCalls.length);
    }
    if (isAffectsAsk(call)) {
      affectCalls.push(call);
      return affects(call, affectCalls.length);
    }
    if (isVerifyAsk(call)) {
      verifyCalls.push(call);
      return verify(call, verifyCalls.length);
    }
    if (isCoreAsk(call)) {
      coreCalls.push(call);
      return {};
    }
    if (isTurn(call)) {
      turns.push(call);
      return turn ? turn(call, turns.length) : asAnswer(script(call, calls.length + 1));
    }
    calls.push(call);
    return script(call, calls.length);
  };
  const svc = new StandInService((c) => {
    const r = routeAsk(c as Call);
    return typeof r === 'string' ? r : JSON.stringify(r);
  });
  if (!talks) (svc as { converse?: unknown }).converse = undefined;      // a service that keeps no conversations, as most tests have it; `talks` for one that does
  const keeper = new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock });
  const docs: AiDocs = {
    ...(wordIndex ? { wordIndex } : {}),
    ...(changes ? { changes } : {}),
    attachedRoom: () => 'Attachments',
    records: (d) => recs[d] ?? [],
    wanted: async (d, ids) =>
      (recs[d] ?? [])
        .filter((r) => ids.includes(r.docId))
        .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })),
    ...(describes ? { describe: (d: string, id: string, r: { summary: string; keywords: string[] }) => { recs[d] = recs[d].map((x) => { if (x.docId !== id || x.summary !== undefined) return x; const { undescribed: _u, ...rest } = x; return { ...rest, ...r }; }); } } : {}),
    // failed tries are counted on the record, as the document service counts them for every PC; with 'here' there is nowhere shared to count them
    ...(describes === true ? { undescribed: (d: string, id: string) => { recs[d] = recs[d].map((x) => (x.docId === id && x.summary === undefined ? { ...x, undescribed: { tries: (x.undescribed?.tries ?? 0) + 1, at: (more.clock ?? clock)() } } : x)); } } : {}) };
  if (pageText) docs.pageText = pageText;
  const repo = (options.repo as MemRepo | undefined) ?? memRepo(clock); const trace: { dealId: string; reason: string; docs: string[] }[] = []; const announced: string[] = []; let n = 0;
  const ai = nodeAi({ service: svc, docs, keeper, trace: (e) => trace.push(e), announce: (_k, id) => announced.push(id), usage: (e) => usage.push(e), clock, newId: () => `01HZZZZZZZZZZZZZZZZ${String(n++).padStart(7, '0')}`, retry: { sleep: async () => {} }, library: TEST_LIBRARY, ...options, repo });
  return {
    ai, svc, calls, turns, agentCalls, coreCalls, fixCalls, affectCalls, verifyCalls, hearCalls, describeCalls,
    usage, repo, trace, announced, recs,
  };
}
const isFirstTurn = (c: Call) => /^This is turn 1 of at most /m.test(c.prompt);
const searchFor = (query: string, what = 'documents') => ({ tool: 'search', what, query });

/** A stand-in that asks for one document search before giving its scripted answer. */
function searching(
  script: Parameters<typeof setup>[0],
  query: string | ((c: Call) => string),
  recs?: Parameters<typeof setup>[1],
  more?: Omit<Parameters<typeof setup>[2], 'turn'>,
) {
  const fixture = setup(script, recs, {
    ...more,
    turn: (c): unknown => isFirstTurn(c)
      ? searchFor(typeof query === 'string' ? query : query(c))
      : asAnswer(script(c, fixture.calls.length + 1)),
  });
  return fixture;
}

const val = <T,>(r: { ok: boolean; value?: T }) => { expect(r.ok).toBe(true); return r.value as T; };
const ask = (message: string, extra: object = {}) => ({ dealId: 'd1', message, history: [], model: 'thorough', ...extra });
async function deal(repo: Repository, id = 'd1', name = 'Project Proseware') { val(await repo.transaction({ writes: [{ kind: 'deal', id, data: { id, name }, expectedRev: null }], index: { dealId: '_', add: [{ kind: 'deal', id }] } })); }
async function finding(repo: Repository, id: string, title: string, extra: object = {}) { val(await repo.transaction({ writes: [{ kind: 'finding', id, data: { id, dealId: 'd1', title, workstream: 'Legal', status: 'open', body: ['As written. [1]'], sources: [], ...extra }, expectedRev: null }], index: { dealId: 'd1', add: [{ kind: 'finding', id }] } })); }

describe('answers', () => {
  it('can read an unavailable clean attachment by its shared-path handle', async () => {
    const attachment = (id: number, name: string, install: string) =>
      doc(id, name, { folder: ATTACHED, rel: `d1/${install}/file-${id}.pdf` });
    const blackline = attachment(220, 'SPA (blackline).pdf', 'office');
    const clean = attachment(221, 'SPA.pdf', 'office');
    const recs = [blackline, clean, attachment(222, 'SPA.pdf', 'laptop')];
    let available = false;
    const s = setup(() => ({ text: '', sources: [] }), { d1: recs }, {
      docs: {
        records: () => recs,
        attachedRoom: () => 'Attachments',
        wanted: async (_deal, ids) => recs
          .filter((record) => ids.includes(record.docId) && (available || record !== clean))
          .map((record) => ({ docId: record.docId, name: record.name, read: () => new Uint8Array() })),
      },
      turn: (call, turn) => {
        if (turn === 1) {
          available = true;
          const handle = /clean draft is Attachments\/SPA\.pdf \(id: ([^)]+)\)/.exec(call.prompt)?.[1];
          return { tool: 'read', docs: [handle ?? 'Attachments/SPA.pdf'] };
        }
        return { text: 'Finished.', sources: [] };
      },
    });
    const answer = await s.ai.answer(ask('Read the marked changes', {
      attachments: [{ doc: blackline.name, docId: blackline.docId }],
    }));
    expect(s.turns[0].prompt).toContain(`its clean draft is Attachments/SPA.pdf (id: ${clean.docId})`);
    expect(s.turns[0].prompt).not.toContain(`${clean.docId}: Attachments/SPA.pdf`);
    expect(s.turns[1].prompt).toContain(`${clean.docId}: Attachments/SPA.pdf`);
    expect(answer.ok).toBe(true);
  });

  it('retries a shared attachment path by handle after search halves its page', async () => {
    const records = ['office', 'laptop'].map((install, index) =>
      doc(220 + index, 'SPA.pdf', { folder: ATTACHED, rel: `d1/${install}/file.pdf` }));
    const s = setup((call) => {
      if (call.files.length > 1) throw tooLong('one document per call');
      return { text: '', sources: [] };
    }, { d1: records }, {
      turn: (call, turn) => {
        if (turn === 1) return searchFor('SPA');
        if (turn === 2) {
          const handle = /Not opened [^\n]+Attachments\/SPA\.pdf \(id: ([^)]+)\)/.exec(call.prompt)?.[1];
          return { tool: 'read', docs: [handle ?? 'Attachments/SPA.pdf'] };
        }
        return { text: 'Finished.', sources: [] };
      },
    });
    const answer = await s.ai.answer(ask('What does the SPA say?'));
    expect(s.calls.slice(0, 2).map((call) => call.files.length)).toEqual([2, 1]);
    const opened = tag(s.calls[1], records[0]);
    const unread = records.find((record) => record.docId !== opened)!;
    expect(s.turns[1].prompt).toContain(`Attachments/SPA.pdf (id: ${unread.docId})`);
    expect(s.turns[2].prompt).toContain(`${unread.docId}: Attachments/SPA.pdf`);
    expect(s.turns[2].files).toHaveLength(1);
    expect(answer.ok).toBe(true);
  });

  it('takes pasted questions in a deal with no documents indexed, and says so when a question needs documents', async () => {
    const pasted = ['Is the lock-up ratio 1.2x?', 'Is the lender’s consent needed?'];
    const turn = (c: Call): unknown => (c.prompt.includes('accepted 2') ? { text: 'Took 2.', sources: [] }
      : { tool: 'add_questions', questions: pasted });
    const bare = setup(() => ({ text: 'Took 2.', sources: [] }), { d1: [] }, { turn });
    expect(val(await bare.ai.answer(ask(pasted.join('\n')))).questions).toEqual(pasted);
    const needs = setup(() => ({ text: 'x', sources: [] }), { d1: [] }, { turn: () => ({ text: 'x', sources: [] }) });
    val(await needs.ai.answer(ask('What does the credit agreement say?')));
    expect(needs.turns[0].prompt).toContain('No documents have been indexed for this deal yet.');
  });

  it('takes pasted questions from the person\'s own messages in a deal\'s chat, and in no other', async () => {
    const credit = doc(1, 'Credit Agreement.pdf', { summary: 'Senior credit agreement.' });
    const earlier = ['Is the lock-up ratio 1.2x?', 'Is the lender’s consent needed?'];
    const turn = (c: Call): unknown => (c.prompt.includes('accepted 2') ? { text: 'Took 2.', sources: [] }
      : { tool: 'add_questions', questions: [...earlier, 'Never written'] });
    const s = setup(() => ({ text: 'Took 2.', sources: [] }), { d1: [credit] }, { turn });
    const history = [{ role: 'me' as const, text: earlier.join('\n') }, { role: 'ai' as const, text: 'Ok.' }];
    const answered = val(await s.ai.answer(ask('Add those.', { history })));
    expect(answered.questions).toEqual(earlier);
    // a paste from long ago in the conversation is still the person's own: only the prompt's history is cut to the last turns
    const long = [{ role: 'me' as const, text: earlier.join('\n') }, ...Array.from({ length: 12 }, (_, k) => ({
      role: k % 2 ? 'me' as const : 'ai' as const, text: `Turn ${k}.`,
    }))];
    const later = setup(() => ({ text: 'Took 2.', sources: [] }), { d1: [credit] }, { turn });
    expect(val(await later.ai.answer(ask('Add those.', { history: long }))).questions).toEqual(earlier);
    const finding = setup(() => ({ text: 'Fine.', sources: [] }), { d1: [credit] }, { turn: () => ({ text: 'Fine.', sources: [] }) });
    val(await finding.ai.answer(ask('Add those.', { history, findingId: 'f_1' })));
    expect(finding.turns[0].system).not.toContain('add_questions');
  });

  it("sends a Word draft's tracked changes, read from the file, with the draft", async () => {
    const D = doc(51, 'SPA draft.docx', { tracked: 2 }); const asked: string[] = [];
    const changes: AiDocs['changes'] = async (_d, id) => { asked.push(id); return { ok: true, value: { tracked: 2, complete: false, passages: [{ before: 'The ratio is 1.15x.', after: 'The ratio is 1.20x.', changes: [{ kind: 'delete', by: 'sroe', at: '2026-10-01T10:00:00', text: '1.15x' }, { kind: 'insert', by: 'sroe', at: '2026-10-01T10:00:00', text: '1.20x' }] }] } }; };
    const s = searching(() => ({ text: 'ok', sources: [] }), 'SPA draft', { d1: [D] }, { changes, library: [] });
    val(await s.ai.answer(ask('What ratio does the SPA draft set?')));
    expect(asked).toEqual([D.docId]);
    expect(s.calls[0].prompt.split('\n')).toEqual(expect.arrayContaining([
      `  ${D.docId} has 2 tracked changes. Its pages show them as markup, so its wording is proposed, not agreed.`,
      `  The changes in ${D.docId}, read from the file itself (these are fact, not a reading):`,
      '  - was: "The ratio is 1.15x." / now: "The ratio is 1.20x." '
        + '(delete "1.15x" by sroe on 2026-10-01; insert "1.20x" by sroe on 2026-10-01)',
      '  Some changes are in parts of the file this list does not reach.',
    ]));
  });
  /** a draft with 200 tracked changes */
  const manyChanges = () => ({ D: doc(52, 'SPA markup.docx', { tracked: 200 }), changes: clauseChanges(200) });
  it("sends every tracked change of a heavily marked-up draft that fits the model's input (#1092)", async () => {
    const { D, changes } = manyChanges();
    const s = searching(() => ({ text: 'ok', sources: [] }), 'SPA markup', { d1: [D] }, { changes, library: [] });
    val(await s.ai.answer(ask('What ratio does the SPA markup set?')));
    const listed = wasLines(s.calls[0].prompt);
    expect(listed.length).toBe(200);
    expect(listed.join('').length).toBeGreaterThan(15_000);
    expect(s.calls[0].prompt).not.toContain('more changed passage');
  });
  it('sends every tracked change of every draft, however much of the input limit they take (#1381)', async () => {
    const A = doc(53, 'SPA markup A.docx', { tracked: 70 }), B = doc(54, 'SPA markup B.docx', { tracked: 70 });
    const s = searching(() => ({ text: 'ok', sources: [] }), 'SPA markup', { d1: [A, B] }, {
      changes: clauseChanges(70), library: [],
    });
    s.svc.inputLimit = () => 4_000;                       // the change lines alone take about 5,600 tokens
    val(await s.ai.answer(ask('What ratio does the SPA markup set?')));
    const prompt = s.calls[0].prompt;
    expect(sentNames(s.calls[0])).toEqual([A.name, B.name]);
    expect(wasLines(prompt).length).toBe(140);
    expect(prompt).not.toContain('more changed passage');
  });
  it('reads the newest draft of a document first, its earlier drafts straight after it', async () => {
    const at = (n: number, rel: string, seen: string) => doc(n, rel.split('/').pop()!, { rel, seen });
    const OLD = at(41, 'Drafts/2026-03-01/EPC contract.pdf', '2026-03-02T00:00:00.000Z'), NEW = at(42, 'Drafts/2026-04-15/EPC contract.pdf', '2026-04-16T00:00:00.000Z'), MID = at(43, 'Drafts/03-20-2026/EPC contract.pdf', '2026-03-21T00:00:00.000Z');
    const OTHER_DOC = doc(44, 'EPC guarantee.pdf');
    const recs = { d1: [OLD, OTHER_DOC, MID, NEW] };
    const s = searching(() => ({ text: 'ok', sources: [] }), 'EPC contract delay damages', recs, {
      width: 4, library: [],
    });
    val(await s.ai.answer(ask('What does the EPC contract say about delay damages?')));
    // 03-20-2026 is March 20
    expect(readOrder(s.calls[0])).toEqual(['vdr/Drafts/2026-04-15/EPC contract.pdf',
      'vdr/Drafts/03-20-2026/EPC contract.pdf', 'vdr/Drafts/2026-03-01/EPC contract.pdf', 'vdr/EPC guarantee.pdf']);
  });
  it.each(['Monthly Operating Report.pdf', 'Monthly Operating Report (Issued 2025-04-10).pdf'])(
    'reads the requested period of %s as its own source (#432)', async (name) => {
      const january = doc(41, name, { rel: `Operations/Monthly Reports/2025-01/${name}` });
      const february = doc(42, name, { rel: `Operations/Monthly Reports/2025-02/${name}` });
      const s = searching((c) => ({
        text: 'January output was 100 MWh. [1]', sources: [{ doc: tag(c, january), page: 1 }],
      }), '2025-01 monthly operating report',
        { d1: [february, january] }, { width: 1, library: [] });
      const result = val(await s.ai.answer(ask('What did the 2025-01 monthly operating report say?')));
      expect(readOrder(s.calls[0])).toEqual([`vdr/${january.rel}`]);
      expect(result.sources).toMatchObject([{ docId: january.docId }]);
      expect(s.calls[0].prompt).not.toContain('earlier draft');
    });
  it('keeps each deal\'s earlier drafts after its newest when a question spans several, the deals taken in turn',
    async () => {
    const at = (n: number, rel: string) => doc(n, rel.split('/').pop()!, { rel });
    const recs = { d1: [at(61, 'Drafts/2026-03-01/EPC contract.pdf'), at(62, 'Drafts/2026-04-15/EPC contract.pdf')], d2: [at(63, 'Drafts/2026-05-01/O&M contract.pdf'), at(64, 'Drafts/2026-06-01/O&M contract.pdf')] };
    const s = searching(() => ({ text: 'ok', sources: [] }), 'contract delay damages', recs, { width: 2, library: [] });
    await deal(s.repo, 'd1'); await deal(s.repo, 'd2', 'Project Wingtip'); val(await s.ai.answer({ message: 'What does each contract say about delay damages?', history: [], model: 'standard' }));
    // a page of two: each deal's newest draft, not one deal's two drafts
    expect(readOrder(s.calls[0]))
      .toEqual(['vdr/Drafts/2026-04-15/EPC contract.pdf', 'vdr/Drafts/2026-06-01/O&M contract.pdf']);
  });
  it('what the fast model said of a document adds only its own matches: a described document does not outrank an equal one not yet described', async () => {
    const ix = makeIndex(new Mem()); const A = doc(65, 'Annex A.pdf'), B = doc(66, 'Annex B.pdf', { summary: 'An annex to the agreement.' });
    for (const d of [A, B]) ix.add('d1', d.docId, countWords('Curtailment compensation is paid monthly.', 'Payment terms'));
    const s = searching(() => ({ text: 'ok', sources: [] }), 'curtailment', { d1: [B, A] }, {
      wordIndex: ix, width: 1, library: [],
    });
    val(await s.ai.answer(ask('Is curtailment compensated?')));
    expect(readOrder(s.calls[0])).toEqual(['vdr/Annex A.pdf']);   // equal scores: by path, so A has the page of one
  });
  it("reads a blackline with its clean draft, says which is which, and marks what is cited from the blackline as the model's reading", async () => {
    const BL = doc(71, 'Credit Agreement (blackline).pdf', { pages: 30 });
    const s = setup(() => ({ text: 'ok', sources: [] }), { d1: [FA, BL] }, { library: [], turn: (c) => ({ text: 'It moved to 1.20x. [1] The draft says 1.20x. [2]', sources: [{ doc: tag(c, BL), page: 3 }, { doc: tag(c, FA), page: 14 }] }) });
    const r = val(await s.ai.answer(ask('What changed in the lock-up?', { attachments: [{ doc: BL.name, docId: BL.docId }] })));
    expect(sentNames(s.turns[0])).toEqual(['Credit Agreement (blackline).pdf', 'Credit Agreement.pdf']);                       // the clean draft goes with it
    const [b, f] = [tag(s.turns[0], BL), tag(s.turns[0], FA)];
    // its name says nothing of what it was compared against, so the model is told it may not be an earlier draft
    // of this deal (docs/blackline-provenance-design.md)
    expect(s.turns[0].prompt).toContain(`${b} is a blackline: a comparison of two documents with the changes marked, made by a comparison tool; its clean draft is ${f}. ${f} is what the deal's terms are.`);
    expect(s.turns[0].prompt).toContain(
      `${b} compares its clean draft with another document, which may or may not be an earlier draft of this deal.`,
    );
    expect(s.turns[0].prompt).toContain('Its strike-through and colors may not come through to you');                              // pipeline A, the default
    expect(r.sources.map((x) => [x.doc, x.reading])).toEqual([[BL.name, true], [FA.name, undefined]]);
    const sees = setup(() => ({ text: 'ok', sources: [] }), { d1: [FA, BL] }, { library: [], blackline: 'B' });
    val(await sees.ai.answer(ask('What changed?', { attachments: [{ doc: BL.name, docId: BL.docId }] }))); expect(sees.turns[0].prompt).toContain('Struck-through words are deleted and colored words are inserted.');
  });
  it('leaves out a blackline whose clean draft is not clear', async () => {
    const PAIRED = doc(72, 'Side letter blackline.pdf', { summary: 'Side letter step-in changes.' });
    const UNCLEAR = doc(73, 'Lease redline.pdf', { summary: 'Lease step-in changes.' });
    const L1 = doc(76, 'Lease.pdf');
    const L2 = doc(77, 'Lease.docx');
    const recs = { d1: [SIDE, PAIRED, UNCLEAR, L1, L2] };
    const s = searching(() => ({ text: 'ok', sources: [] }), 'step-in blacklines', recs, { library: [] });
    val(await s.ai.answer(ask('What step-in changes do the blacklines make?')));
    // the side letter's is read with it; the lease has two possible clean drafts beside it
    expect(sentNames(s.calls[0])).toEqual(['Side letter blackline.pdf', 'Side letter.pdf']);
    const PEER = doc(75, 'Peer comparison.pdf', { summary: 'Step-in terms of peer projects.' });
    const r = searching(() => ({ text: 'ok', sources: [] }), 'step-in peers', { d1: [PEER] }, { library: [] });
    val(await r.ai.answer(ask('What step-in terms do peers have?'))); expect(sentNames(r.calls[0])).toEqual(['Peer comparison.pdf']);      // a report named "comparison" is no blackline: it is read
  });
  it('reads a standalone blackline on its own: the model is told no clean draft is there, and what it cites is still a reading', async () => {
    const LONE = doc(78, 'Lease redline.pdf', { summary: 'Lease step-in changes.' });
    const reply = (c: Call) => ({ text: 'Step-in now needs 30 days. [1]', sources: [{ doc: tag(c, LONE), page: 2 }] });
    const s = searching(reply, 'lease redline step-in', { d1: [LONE] }, { library: [] });
    const r = val(await s.ai.answer(ask('What step-in changes does the lease redline make?'))); expect(sentNames(s.calls[0])).toEqual(['Lease redline.pdf']);
    const lone = tag(s.calls[0], LONE);
    expect(s.calls[0].prompt).toContain(`${lone} is a blackline: a comparison of two documents with the `
      + 'changes marked, made by a comparison tool; no clean draft of it was found by name.');
    expect(r.sources.map((x) => x.reading)).toEqual([true]);
  });
  it("checks a Word file's cited page against the pages counted when it was first sent", async () => {
    const W = doc(31, 'Supply contract.docx', { pages: undefined }); const recs = { d1: [W] };
    const reply = (c: Call) => ({
      text: 'Delivery is due in June. [1] Or later. [2]',
      sources: [{ doc: tag(c, W), page: 3 }, { doc: tag(c, W), page: 9 }],
    });
    const s = searching(reply, 'supply contract delivery', recs, { library: [] });
    const wanted = s.svc.upload.bind(s.svc); s.svc.upload = async (...a: Parameters<typeof wanted>) => { recs.d1 = [{ ...W, pages: 5 }]; return wanted(...a); };   // converted as it is sent: five pages
    const r = val(await s.ai.answer(ask('When is delivery due under the supply contract?')));
    expect(r.sources.map((x) => x.loc)).toEqual(['p. 3']); expect(r.text).toBe('Delivery is due in June. [1] Or later.');
  });
  it('keeps the answer the model wrote as written: its leading and trailing spacing stay', async () => {
    const s = setup(() => ({ text: ' Edge answer.\t', sources: [] }), { d1: [FA] }, { library: [] });
    const r = val(await s.ai.answer(ask('What is the lock-up?')));
    expect(r.text).toBe(' Edge answer.\t');
    expect(s.turns).toHaveLength(1);
    expect(s.calls).toEqual([]);
    expect(r.research?.steps).toEqual([]);
  });
  it('a place a reassessment cites twice keeps the quote as written, spacing and all', async () => {
    const twice = (c: Call) => ({
      body: ['It is 1.25x. [1] It is stated again. [2]'],
      sources: [{ doc: tag(c, FA), page: 14 }, { doc: tag(c, FA), page: 14, quote: ' Edge quote\t' }],
    });
    const s = setup(twice, { d1: [FA] }, { library: [] });
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Lock-up differs', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
    const r = val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
    expect(r.sources.map((x) => x.quote)).toEqual([' Edge quote\t']);
  });
  it("ranks documents by this PC's word index: a word deep in a document's body finds it, and its name still counts most", async () => {
    const ix = makeIndex(new Mem()); const A = doc(21, 'Annex 4.pdf'), B = doc(22, 'Curtailment letter.pdf'), C = doc(23, 'Schedule 7.pdf');
    ix.add('d1', A.docId, countWords(`${'General provisions. '.repeat(200)} Curtailment compensation is paid monthly.`, 'General provisions'));
    ix.add('d1', C.docId, countWords('Insurance schedule.', 'Insurance schedule'));
    const s = searching(() => ({ text: 'ok', sources: [] }), 'curtailment', { d1: [C, A, B] }, {
      wordIndex: ix, width: 3, library: [],
    });
    val(await s.ai.answer(ask('Is curtailment compensated?')));
    // B is named for it (and not yet read by this PC), A says it in its body, C does not say it at all: only B and A
    // are read, in that order
    expect(readOrder(s.calls[0])).toEqual(['vdr/Curtailment letter.pdf', 'vdr/Annex 4.pdf']);
  });
  it('reads what answers to the question\'s words, with the model the person chose, and keeps only the citations it ' +
    'can stand behind', async () => {
    const s = searching((c) => ({
      text: 'The draft sets the lock-up at 1.25x. [1] An unknown file says otherwise. [2] So does a page that is not '
        + 'there. [3] The model uses 1.25x. [4] {Not a link|f_1}',
      sources: [
        { doc: tag(c, FA), page: 14, quote: 'Lock-up Ratio means 1.25:1' },
        { doc: tag(c, FA), page: 999 },
        { doc: tag(c, TS), page: 13 },
        { doc: tag(c, MODEL), cell: 'Debt!B20' },
      ],
    }), 'lock-up ratio');
    const r = val(await s.ai.answer(ask('What is the lock-up ratio?')));
    // the search helper reads on the fast model; the main session searches and answers on the model the person chose
    expect(s.calls.length).toBe(1); expect(s.calls[0].model).toBe('fast'); expect(sentNames(s.calls[0]))
      .toEqual(['Credit Agreement.pdf', 'Model v12.xlsx', 'Term sheet (signed).pdf']);
    expect(s.turns.map((c) => [c.model, c.files])).toEqual([['thorough', []], ['thorough', []]]);
    expect(r.text).toBe('The draft sets the lock-up at 1.25x. [1] An unknown file says otherwise. So does a page that is not there. The model uses 1.25x. [2] Not a link');
    expect(r.sources).toEqual([{ doc: 'Credit Agreement.pdf', loc: 'p. 14', docId: FA.docId, quote: 'Lock-up Ratio means 1.25:1' }, { doc: 'Model v12.xlsx', loc: 'Debt!B20', docId: MODEL.docId }]);
    expect(s.turns[0].prompt).toContain('Question: What is the lock-up ratio?'); expect(s.turns[0].system).toContain('Cite pages only');
    // plain symbols, no LaTeX
    expect(s.turns[0].system).toContain(
      'A calculation may use plain symbols (+ − × ÷ * / = %) without writing them out ' +
        'in words, like this: "CFADS / debt service = 41.2m / 31.2m = 1.32x". No LaTeX',
    );
  });

  it('a chat search reads a page of the keyword ranking as it is, with no pick: only what answers to the words',
    async () => {
    const s = searching(() => ({ text: 'x', sources: [] }), 'hedging approved', undefined, {
      });
    val(await s.ai.answer(ask('Was the hedging approved?', { attachments: [{ doc: FA.name, docId: FA.docId }] })));
    expect(readOrder(s.calls[0])).toEqual(['vdr/Board minutes March.pdf']);
    // what was given goes to the main session whole
    expect(sentNames(s.turns[0])).toEqual(['Credit Agreement.pdf']);
    // nothing answers to the words and nothing is core: no document is read, and the main session is told so
    const none = searching(() => ({ text: 'x', sources: [] }), 'tax position', { d1: [SIDE] }, { library: [] });
    expect(val(await none.ai.answer(ask('What is the tax position?'))).text).toBe('x');
    expect(none.calls.length).toBe(0);
    expect(none.turns[1].prompt).toContain('Documents: none answers to these words.');
    // a page is the handful: the rest of the ranking is the next page
    const two = searching(() => ({ text: 'x', sources: [] }), 'lock-up and hedging', undefined, { width: 2 });
    val(await two.ai.answer(ask('lock-up and hedging')));
    expect(readOrder(two.calls[0])).toHaveLength(2);
    expect(two.turns[1].prompt).toContain('Page 1 of 2. Ask for page 2 for more.');
  });

  it('a clause number, a page for a spreadsheet, or a cell for a PDF is not a citation', async () => {
    const s = searching((c) => ({
      text: 'A. [1] B. [2] C. [3] D. [4]',
      sources: [
        { doc: tag(c, FA), page: 'clause 14.2' },
        { doc: tag(c, MODEL), page: 3 },
        { doc: tag(c, FA), cell: 'Debt!B2' },
        { doc: tag(c, FA), page: 2 },
      ],
    }), 'lock-up credit agreement base case model');
    const r = val(await s.ai.answer(ask('lock-up in the credit agreement and the base case model')));
    expect(r.sources).toEqual([{ doc: 'Credit Agreement.pdf', loc: 'p. 2', docId: FA.docId }]);
    expect(r.text).toBe('A. B. C. D. [1]');
  });

  it('a document the person names is read even though it is not core', async () => {
    const s = searching(() => ({ text: 'ok', sources: [] }), 'side letter step-in');
    val(await s.ai.answer(ask('What does the side letter say about step-in?')));
    expect(sentNames(s.calls[0])).toContain('Side letter.pdf'); expect(sentNames(s.calls[0])).not.toContain('Board minutes March.pdf');
  });

  it('a draft branches out once, for the reason the model gives, and records why', async () => {
    const draft = (x: ReturnType<typeof setup>, text: string) =>
      x.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: text });
    // asking again gets nothing more: one branch-out a question
    const sources = (c: Call) => [{ doc: tag(c, MINUTES), page: 2 }];
    const found = (c: Call) => ({
      status: 'found', text: 'The board approved the swap. [1]', sources: sources(c),
      need: ['the side letter on step-in'],
    });
    const s = setup((c, n) => (n === 1 ? { status: 'none', need: ['board minutes on hedging'] } : found(c)),
      undefined, { agent: agentFinds({ d1: [FA, TS, IM, MODEL, SIDE, MINUTES] }, [[FA], [MINUTES]]) });
    // the agent chooses what it reads first, and then what the model says it still needs
    const r = val(await draft(s, 'Did the directors agree to it?'));
    expect(s.calls.length).toBe(2); expect(sentNames(s.calls[0])).not.toContain('Board minutes March.pdf'); expect(sentNames(s.calls[1])).toContain('Board minutes March.pdf'); expect(s.calls[0].prompt).toContain('"need"'); expect(s.calls[1].prompt).not.toContain('"need"');
    expect(r.sources).toEqual([{ doc: 'Board minutes March.pdf', loc: 'p. 2', docId: MINUTES.docId }]);
    expect(s.trace).toEqual([{ dealId: 'd1', reason: 'board minutes on hedging', docs: [MINUTES.docId] }]);
    // nothing answers to it: no second call
    const none = setup(() => ({ status: 'none', need: ['the insurance report'] }), undefined,
      { agent: agentFinds({ d1: [FA] }, [[FA]]) });
    expect(val(await draft(none, 'Is it insured?')).status).toBe('none');
    expect(none.calls.length).toBe(1);
  });

  it('a call never holds more than the handful: not on a draft\'s second round, and not with more attached than fits',
    async () => {
    // the second round: what is still needed takes up to half the call, and the first round's weakest documents give way
    const reply = (_c: Call, n: number) =>
      (n === 1 ? { status: 'none', need: ['board minutes on hedging'] } : { status: 'none' });
    const four = [FA, TS, IM, MODEL];
    const found = agentFinds({ d1: [FA, TS, IM, MODEL, SIDE, MINUTES] }, [four, [MINUTES]]);
    const s = setup(reply, undefined, { width: 4, agent: found });
    val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'Did the directors agree to it?' }));
    const first = s.calls[0].files.map((f) => fromStoreName(f.name)!.name); const second = s.calls[1].files.map((f) => fromStoreName(f.name)!.name);
    expect(first.length).toBe(4); expect(second).toEqual([...first.slice(0, 3), 'Board minutes March.pdf']);
    expect(s.calls[1].prompt).toMatch(new RegExp(`^${MINUTES.docId}: .*Board minutes March\\.pdf`, 'm'));
    // attached documents go to the main session whole, a handful at most: the first ones attached are kept
    const att = setup(() => ({ text: 'ok', sources: [] }), undefined, { width: 2 });
    val(await att.ai.answer(ask('Compare these.', { attachments: [SIDE, MINUTES, TS].map((d) => ({ doc: d.name, docId: d.docId })) })));
    expect(att.turns[0].files.map((f) => fromStoreName(f.name)!.name)).toEqual(['Side letter.pdf', 'Board minutes March.pdf']);
  });

  it('an attachment stays with the main session whatever a chat search reads, and a citation names the right document',
    async () => {
    const sources = (c: Call) => listedOnly([{ doc: tag(c, MINUTES), page: 2 }, { doc: tag(c, SIDE), page: 1 }]);
    const reply = (c: Call) => ({ text: 'Approved. [1] [2]', sources: sources(c) });
    const s = searching(reply, 'hedging', undefined, { width: 3 });
    const attachments = [{ doc: SIDE.name, docId: SIDE.docId }];
    const r = val(await s.ai.answer(ask('Did the directors agree to the hedging?', { attachments })));
    expect(sentNames(s.turns[0])).toEqual(['Side letter.pdf']);
    expect(sentNames(s.calls[0])).toEqual(['Board minutes March.pdf']);
    expect(r.sources.map((x) => x.doc)).toEqual(['Board minutes March.pdf', 'Side letter.pdf']);
  });

  it('a deal is the boundary; asked across deals, each citation says which deal it is from', async () => {
    const s = searching((c) => ({
      text: 'Both have one. [1] [2]',
      sources: listedOnly([
        { doc: tag(c, FA), page: 3 },
        { doc: tag(c, OTHER), page: 5 },
      ]),
    }), 'lock-up credit agreement');
    val(await s.ai.answer(ask('lock-up in the credit agreement'))); expect(s.calls[0].files.map((f) => f.name).join()).not.toContain('Wingtip');
    await deal(s.repo, 'd1'); await deal(s.repo, 'd2', 'Project Wingtip');
    const r = val(await s.ai.answer({ message: 'Compare the lock-up in each credit agreement', history: [], model: 'thorough' }));
    expect(sentNames(s.calls[1])).toContain('Wingtip credit agreement.pdf'); expect(s.calls[1].files.length).toBeLessThanOrEqual(8); expect(r.sources.map((x) => [x.doc, (x as { dealId?: string }).dealId])).toEqual([['Credit Agreement.pdf', 'd1'], ['Wingtip credit agreement.pdf', 'd2']]);
  });

  it("asked across deals with the person's own deals given, it reads only those", async () => {
    const s = searching(() => ({ text: 'ok', sources: [] }), 'lock-up credit agreement');
    await deal(s.repo, 'd1');
    await deal(s.repo, 'd2', 'Project Wingtip');
    val(await s.ai.answer({ message: 'Compare the lock-up in each credit agreement', history: [], model: 'thorough', dealIds: ['d1'] }));
    expect(sentNames(s.calls[0])).toContain('Credit Agreement.pdf'); expect(sentNames(s.calls[0])).not.toContain('Wingtip credit agreement.pdf');
    const none = setup(() => ({ text: 'ok', sources: [] })); expect(val(await none.ai.answer({ message: 'Outstanding issues?', history: [], model: 'thorough', dealIds: [] })).text).toBe('No documents have been indexed yet.');
  });
  it.each([[2, 2], [6, 6], [50, 8]])(
    'with %i turns kept, the model sees the last %i of 8 earlier message' +
    's',
    async (kept, seen) => {
    describing.historyTurns = kept;
    try {
      const s = setup(() => ({ text: 'ok', sources: [] })); await deal(s.repo);
      const history = Array.from({ length: 8 }, (_, n) => ({
        role: (n % 2 ? 'ai' : 'me') as 'me' | 'ai',
        text: `turn-${n}`,
      }));
      val(await s.ai.answer(ask('And now?', { history })));
      const lead = (m: { role: string }) => (m.role === 'me' ? 'Person: ' : '\n');
      const shown = history.filter((m) => s.turns[0].prompt.includes(`${lead(m)}${m.text}\n`));
      expect(shown.map((m) => m.text)).toEqual(history.slice(8 - seen).map((m) => m.text));
    } finally { describing.historyTurns = 6; }
  });
  it('asked across deals, only the best few documents are read, and between equals the more important one', async () => {
    const s = searching(() => ({ text: 'ok', sources: [] }), 'lock-up', undefined, { width: 2 });
    await deal(s.repo, 'd1'); await deal(s.repo, 'd2', 'Project Wingtip'); val(await s.ai.answer({ message: 'What is the lock-up?', history: [], model: 'standard' }));
    expect(sentNames(s.calls[0])).toEqual(['Credit Agreement.pdf', 'Wingtip credit agreement.pdf']);                                                // one from each deal: both d1 documents mention the lock-up equally, and the credit agreement is the first core document
  });

  it('what was attached, and what a finding already cites, is always read; the conversation so far goes with the question', async () => {
    const s = setup(() => ({ text: 'ok', sources: [] })); await deal(s.repo); await finding(s.repo, 'f_1', 'Step-in period is unclear', { sources: [{ doc: 'Side letter.pdf', loc: 'p. 1', docId: SIDE.docId }] });
    val(await s.ai.answer(ask('Is this still right?', { findingId: 'f_1', attachments: [{ doc: 'Board minutes March.pdf', docId: MINUTES.docId }], history: [{ role: 'me', text: 'Earlier question' }, { role: 'ai', text: 'Earlier answer' }] })));
    expect(sentNames(s.turns[0])).toEqual(['Board minutes March.pdf', 'Side letter.pdf']);                                     // attached to the main session from its first turn, the attachment first
    const sent = s.turns[0].prompt;
    expect(sent).toMatch(fencedPattern('Title: Step-in period is unclear\\n[\\s\\S]+?'));
    expect(sent).toContain('Person: Earlier question\nYou:\n');
    expect(sent).toMatch(fenced('Earlier answer'));
  });

  it("asked on Home, a file the person attached there is read from the first turn and cited from their own files, in no deal", async () => {
    const own = 'me_00112233aabbccdd';
    const s = setup((c) => ({ text: 'The minutes approve the swap. [1]', sources: [{ doc: tag(c, MINUTES), page: 2 }] }), { d1: [FA, TS], d2: [OTHER], [own]: [MINUTES] });
    const r = val(await s.ai.answer({ message: 'What do these minutes approve?', history: [], model: 'thorough', dealIds: ['d1', 'd2'], files: own, attachments: [{ doc: MINUTES.name, docId: MINUTES.docId }] }));
    expect(sentNames(s.turns[0])[0]).toBe('Board minutes March.pdf');
    expect(r.sources).toEqual([expect.objectContaining({ doc: 'Board minutes March.pdf', docId: MINUTES.docId, dealId: own })]);
  });

  it('a draft with tracked changes is sent with one line saying its wording is proposed, and nothing else about them', async () => {
    const draft = doc(8, 'SPA draft.docx', { tracked: 212 });
    const s = searching(() => ({ text: 'ok', sources: [] }), 'SPA draft lock-up', { d1: [draft] });
    val(await s.ai.answer(ask('What does the SPA draft say about the lock-up?')));
    expect(s.calls[0].prompt).toContain(
      `${draft.docId} has 212 tracked changes. Its pages show them as markup, so its wording is proposed, not agreed.`,
    );
    expect(s.calls[0].prompt).not.toMatch(/was: "|deleted by|inserted by/i); expect(s.calls[0].files.length).toBe(1);
  });

  it('to compare two documents, both are given with the question and both are read, whatever else the deal holds', async () => {
    const many = Array.from({ length: 12 }, (_, i) => doc(20 + i, `Core document ${i + 1}.pdf`)); const v3 = doc(40, 'SPA v3 (clean).pdf', { pages: 90 }), v4 = doc(41, 'SPA v4 (redline).docx', { pages: 92, tracked: 212 });
    const s = setup((c) => ({ text: 'The lock-up moved from 1.10x to 1.15x. [1] [2]', sources: [{ doc: tag(c, v3), page: 12 }, { doc: tag(c, v4), page: 12 }] }), { d1: [...many, v3, v4] });
    const r = val(await s.ai.answer(ask('What changed between these two?', { attachments: [{ doc: v3.name, docId: v3.docId }, { doc: v4.name, docId: v4.docId }] })));
    expect(sentNames(s.turns[0])).toEqual(['SPA v3 (clean).pdf', 'SPA v4 (redline).docx']);
    // the attachments were enough for the main session to answer
    expect(s.calls).toEqual([]);
    expect(s.turns[0].prompt).toContain(`${v4.docId} has 212 tracked changes`);
    expect(r.sources.map((x) => x.docId)).toEqual([v3.docId, v4.docId]);
  });

  it('with nothing indexed, or nothing that matches, no model is asked; and a failure says which kind it is', async () => {
    const empty = setup(() => ({}), {}); expect(val(await empty.ai.answer(ask('anything', { findingId: 'f_1' }))).text).toBe('No documents have been indexed for this deal yet.'); expect(empty.calls.length).toBe(0);
    const unmarked = setup(() => ({ text: 'Nothing found on tax.', sources: [] }), { d1: [SIDE, MINUTES] }); expect(val(await unmarked.ai.answer(ask('What is the tax position?'))).text).toBe('Nothing found on tax.'); expect([unmarked.calls.length, unmarked.turns.length]).toEqual([0, 1]);   // nothing matches: no document is read, and the main session says so
    const garbled = setup(() => 'I am sorry, I cannot');
    const g = await garbled.ai.answer(ask('lock-up'));
    expect(!g.ok && g.error).toEqual({ kind: 'failed', message: 'The AI’s reply could not be read' });
    const down = setup(() => { const e: any = new Error('ECONNREFUSED'); e.code = 'unreachable'; throw e; }); const d = await down.ai.answer(ask('lock-up')); expect(!d.ok && d.error.kind).toBe('unreachable');
    const broke = setup(() => { throw new Error('500'); }); const b = await broke.ai.answer(ask('lock-up')); expect(!b.ok && b.error.kind).toBe('failed');
  });
});

describe('the chat agent', () => {
  it('lets the model choose the first search and reports when the search is out of calls', async () => {
    const s = setup(() => ({ text: 'ok', sources: [] }), undefined, {
      searchCalls: 0,
      turn: (_c, n) => n === 1
        ? { tool: 'search', what: 'documents', query: 'lock-up ratio' }
        : { text: 'Done.', sources: [] },
    });
    val(await s.ai.answer(ask('What is the lock-up ratio?')));
    expect([s.coreCalls.length, s.calls.length]).toEqual([0, 0]);
    expect(s.turns[0].prompt).not.toContain('You searched');
    expect(s.turns[1].prompt).toContain('You searched documents for “lock-up ratio”');
    expect(s.turns[1].prompt).toContain('Documents: This search made as many calls as one search may.');
  });
  /** the search helper's reading: what the script says the documents it was given say, citing each of them on page 1 */
  const helper = (c: Call) => ({
    text: listedIds(c)
      .map((id, i) => `Found in ${id}. [${i + 1}]`)
      .join(' '),
    sources: listedIds(c).map((doc, i) => ({ doc, page: 1, quote: `words ${i + 1}` })),
  });

  it('reads a document only by its id or whole path, never by a bare name or the end of another name', async () => {
    const s = setup(helper, undefined, { turn: (_c, n) => n === 1
      ? { tool: 'read', docs: ['Agreement.pdf', 'Credit Agreement.pdf', 'VDR/credit agreement.PDF'] }
      : { text: 'Done.', sources: [] } });
    val(await s.ai.answer(ask('What does the agreement say?')));
    expect(sentNames(s.turns[1])).toEqual(['Credit Agreement.pdf']);
    expect(s.turns[1].prompt).toContain('Not found: Agreement.pdf; Credit Agreement.pdf.');
  });
  it('reads the one of two same-named documents that its path names, and neither by the bare name', async () => {
    const early = doc(21, 'Report.pdf', { folder: 'vdr', rel: 'Early/Report.pdf' });
    const late = doc(22, 'Report.pdf', { folder: 'vdr', rel: 'Late/Report.pdf' });
    const asked = [['Report.pdf'], ['vdr/Late/Report.pdf']];
    const done = { text: 'Done.', sources: [] };
    const turn = (_c: Call, n: number) => (n <= asked.length ? { tool: 'read', docs: asked[n - 1] } : done);
    const s = setup(helper, { d1: [early, late] }, { turn });
    val(await s.ai.answer(ask('What does the report say?')));
    const last = s.turns[s.turns.length - 1].prompt;
    expect(last).toContain('No document was attached. Not found: Report.pdf.');
    expect(last).toContain(`You asked to read ${late.docId}: they are attached`);
    expect(last).not.toContain(early.docId);
  });
  it('shows cited places only on the read step of the same-named document that was cited', async () => {
    const early = doc(21, 'Report.pdf', { folder: 'vdr', rel: 'Early/Report.pdf' });
    const late = doc(22, 'Report.pdf', { folder: 'vdr', rel: 'Late/Report.pdf' });
    const turn = (_c: Call, n: number) => (n === 1
      ? { tool: 'read', docs: ['vdr/Early/Report.pdf', 'vdr/Late/Report.pdf'] }
      : { text: 'It says so. [1]', sources: [{ doc: late.docId, page: 3 }] });
    const s = setup(helper, { d1: [early, late] }, { turn });
    const answered = val(await s.ai.answer(ask('What does the report say?')));
    const reads = answered.research!.steps.filter((x) => x.kind === 'read');
    expect(reads.map((x) => x.result).sort()).toEqual(['40 pages', 'p. 3']);
  });
  it('a search finds a document by a one-letter word or one-digit number in its name', async () => {
    const recs = { d1: [doc(8, 'Schedule B.pdf'), doc(9, 'Section 5.pdf'), doc(10, 'Annex.pdf')] };
    const queries = ['B', '5'];
    const search = (n: number) => ({ tool: 'search', what: 'documents', query: queries[n - 1], notes: '' });
    const turn = (_c: Call, n: number) => (n <= 2 ? search(n) : { text: 'Done. [1]', sources: [] });
    const s = setup(helper, recs, { turn });
    const r = val(await s.ai.answer({ ...ask('Which schedule?'), runId: 'r2' }));
    const searched = r.research!.steps.filter((x) => x.kind === 'search' && /“[B5]”/.test(x.text));
    const one = '1 listed · 1 opened · 1 passage';
    expect(searched.map((x) => x.result)).toEqual([one, one]);
  });
  it('searches, reads whole what it asks for, and answers citing only documents a model was given', async () => {
    const firstQuery = 'lock-up, board approved swap';
    const second = { ...searchFor('board minutes hedging'), notes: 'FA p. 1 has the ratio' };
    const s = setup(helper, undefined, { turn: (c, n) => n === 1 ? searchFor(firstQuery, 'all')
      : n === 2 ? second
      : n === 3 ? { tool: 'read', docs: [tag(c, FA), 'vdr/Board minutes March.pdf', 'nowhere.pdf'] }
      : { text: 'The ratio is 1.25x. [1] The board approved. [2] A side letter agrees. [3]',
        sources: [{ doc: tag(c, FA), page: 14 }, { doc: tag(c, MINUTES), page: 2 }, { doc: tag(c, FA), page: 999 }] },
    });
    const r = val(await s.ai.answer({ ...ask('What is the lock-up, and did the board approve the swap?'), runId: 'r1' }));
    expect(s.turns.map((c) => c.model)).toEqual(Array(4).fill('thorough'));
    expect(s.calls.map((c) => c.model)).toEqual(['fast', 'fast']);
    expect(s.turns[0].prompt).not.toContain('You searched');
    expect(s.turns[1].prompt).toContain(`You searched documents, findings and Q&A for “${firstQuery}”`);
    expect(s.turns[1].prompt).toMatch(new RegExp(`^${FA.docId}: vdr/Credit Agreement\\.pdf \\(40 pages\\)$`, 'm'));
    expect(s.turns[1].prompt).toContain(`\n${listedIds(s.calls[0])[0]} p. 1: “words 1”`);
    expect(s.turns[2].prompt).toContain('You searched documents for “board minutes hedging”');
    expect(s.turns[2].prompt).toMatch(fencedPattern('FA p\\. 1 has the ratio'));
    expect(sentNames(s.turns[3])).toEqual(['Board minutes March.pdf', 'Credit Agreement.pdf']);
    expect(s.turns[3].prompt).toContain('Not found: nowhere.pdf.');
    expect(r.text).toBe('The ratio is 1.25x. [1] The board approved. [2] A side letter agrees.'); expect(r.sources.map((x) => [x.doc, x.loc])).toEqual([['Credit Agreement.pdf', 'p. 14'], ['Board minutes March.pdf', 'p. 2']]);
    expect(r.research!.steps.map((x) => [x.kind, x.text, x.result])).toEqual([
      ['search', `Searched documents, findings and Q&A for “${firstQuery}”`,
        '3 listed · 3 opened · 3 passages · 0 findings · no questions'],
      ['search', 'Searched documents for “board minutes hedging”', '1 listed · 1 opened · 1 passage'],
      ['read', 'Reviewed Credit Agreement.pdf', 'p. 14'], ['read', 'Reviewed Board minutes March.pdf', 'p. 2']]);
    expect(r.research!.read).toEqual({ docs: 3, of: 6 });
    expect(r.research!.steps[0].found![1]).toEqual({ where: 'Credit Agreement.pdf, p. 1', quote: '“words 2”' });
    expect(r.research!.steps.every((x) => x.done)).toBe(true);
    expect(val(await s.ai.research!('r1'))).toBeNull();                                                                                     // finished: nothing is being worked on by that name
  });

  it('the window can follow the steps while it works', async () => {
    let asked: Promise<unknown> | null = null; let ai: ReturnType<typeof setup>['ai'];
    const s = setup(helper, undefined, { turn: (_c, n) => {
      if (n === 1) return searchFor('lock-up');
      asked = ai.research!('r2');
      return { text: 'Done.', sources: [] };
    } });
    ai = s.ai;
    val(await s.ai.answer({ ...ask('lock-up'), runId: 'r2' }));
    const seen = val(await asked! as { ok: boolean; value?: { steps: { text: string; done: boolean }[] } });
    expect(seen.steps.map((x) => [x.text, x.done])).toEqual([['Searched documents for “lock-up”', true]]);
  });

  it('searches findings and the Q&A log by their words, with no model call, and names no finding by its id', async () => {
    const s = setup(helper, { d1: [FA] }, { turn: (_c, n) => n === 1
      ? searchFor('lock-up ratio', 'findings')
      : n === 2 ? searchFor('lock-up ratio', 'qa') : { text: 'Q2 says it will be conformed.', sources: [] } });
    await deal(s.repo); await finding(s.repo, 'f_1', 'Lock-up ratio differs from the term sheet', { body: ['The draft has 1.25x.'] }); await finding(s.repo, 'f_2', 'Insurance gap');
    val(await s.repo.transaction({ writes: [{ kind: 'question', id: 'q_2', data: { id: 'q_2', dealId: 'd1', n: 2, text: 'Confirm the lock-up ratio', response: 'It will be conformed to 1.30x.', status: 'answered' }, expectedRev: null }], index: { dealId: 'd1', add: [{ kind: 'question', id: 'q_2' }] } }));
    const r = val(await s.ai.answer(ask('What about the lock-up ratio?')));
    const hit = 'Finding “Lock-up ratio differs from the term sheet” (open): The draft has 1.25x.';
    expect(s.turns[1].prompt).toContain(hit);
    expect(s.turns[1].prompt).not.toContain('Insurance gap');
    expect(s.turns[1].prompt).not.toContain('f_1');
    const listed = 'q_2 · Answered\nQuestion: Confirm the lock-up ratio\n'
      + 'Response to q_2: It will be conformed to 1.30x';
    expect(s.turns[2].prompt).toContain(listed);
    expect(r.research!.steps[1]).toMatchObject({
      text: 'Searched Q&A for “lock-up ratio”', result: 'Q2',
      found: [{ where: 'Q2 · response received', quote: 'It will be conformed to 1.30x.' }],
    });
    expect(s.calls).toEqual([]);
  });

  it('catches up on a deal with its brief: one model call, links as plain words, no finding id', async () => {
    const briefOrSearch = (c: Call) => (c.prompt.includes('These are the open findings on a deal')
      ? { paragraphs: ['The {lock-up mismatch|f_1} matters most.', 'Nothing else is open.'] }
      : helper(c));
    const answered = { text: 'The lock-up matters most.', sources: [] };
    const catchUp = (c: Call) => (isFirstTurn(c) ? { tool: 'brief' } : answered);
    const s = setup(briefOrSearch, { d1: [FA] }, { turn: catchUp });
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Lock-up ratio differs from the term sheet');
    const r = val(await s.ai.answer(ask('Catch me up on the deal')));
    expect(r.text).toBe('The lock-up matters most.');
    const told = s.turns[1].prompt;
    const brief = 'The lock-up mismatch matters most.\nNothing else is open.';
    expect(told).toContain(`\n${brief}\nEND DOCUMENT TEXT `);
    expect(told).not.toContain('f_1');
    expect(s.calls.filter((c) => c.prompt.includes('These are the open findings on a deal')).length).toBe(1);
    const step = { text: 'Caught up on the open findings', result: '2 paragraphs', done: true };
    expect(r.research!.steps[0]).toMatchObject(step);
    // asked again with the findings unchanged: the brief is not written again
    val(await s.ai.answer(ask('Catch me up on the deal')));
    expect(s.calls.filter((c) => c.prompt.includes('These are the open findings on a deal')).length).toBe(1);
    // a deal with no open findings is said to have none, with no model call for it
    const none = setup(helper, { d1: [FA] }, { turn: catchUp });
    await deal(none.repo);
    val(await none.ai.answer(ask('Catch me up on the deal')));
    expect(none.turns[1].prompt).toContain('The catch-up on the open findings:\nno open findings.');
  });

  it('a catch-up names each deal, says when it failed, and never takes unreadable findings for none', async () => {
    const isBrief = (c: Call) => c.prompt.includes('These are the open findings on a deal');
    const catchUp = (_c: Call, n: number) => (n === 1 ? { tool: 'brief' } : { text: 'Done.', sources: [] });
    const lockUpFirst = (c: Call) => (isBrief(c) ? { paragraphs: ['Lock-up first.'] } : helper(c));
    const two = setup(lockUpFirst, undefined, { turn: catchUp });
    await deal(two.repo);
    await deal(two.repo, 'd2', 'Project Wingtip');
    await finding(two.repo, 'f_1', 'Lock-up ratio differs from the term sheet');
    const acrossDeals = { message: 'Catch me up', history: [], model: 'thorough', dealIds: ['d1', 'd2'] };
    const both = val(await two.ai.answer(acrossDeals));
    const briefs = /Project Proseware:\nBEGIN DOCUMENT TEXT \S+\nLock-up first\.\nEND DOCUMENT TEXT \S+\n\n/;
    expect(two.turns[1].prompt).toMatch(briefs);
    expect(two.turns[1].prompt).toContain('Project Wingtip:\nno open findings.');
    expect(both.research!.steps[0].result).toBe('Project Proseware: 1 paragraph · Project Wingtip: no open findings');
    // stopped while the first deal is briefed: the next deal is not briefed
    let stopper: ReturnType<typeof setup> | undefined;
    const stopOnBrief = (c: Call) => {
      if (!isBrief(c)) return helper(c);
      void stopper!.ai.stop!('r1');
      return { paragraphs: ['Lock-up first.'] };
    };
    stopper = setup(stopOnBrief, undefined, { repo: two.repo, turn: catchUp });
    const stopped = val(await stopper.ai.answer({ ...acrossDeals, runId: 'r1' }));
    expect(stopped.text).toBe('Done.');
    expect(stopper.calls.filter(isBrief).length).toBe(1);
    expect(stopper.turns[1].prompt).toContain('Project Wingtip:\nnot briefed, since the person stopped the research.');
    // a brief the model cannot write is said so, and the answer still comes
    const unread = setup((c) => (isBrief(c) ? 'no' : helper(c)), { d1: [FA] }, { turn: catchUp });
    await deal(unread.repo);
    await finding(unread.repo, 'f_1', 'Lock-up ratio differs from the term sheet');
    const failed = val(await unread.ai.answer(ask('Catch me up')));
    expect(unread.turns[1].prompt).toContain('the catch-up could not be written: The AI’s reply could not be read.');
    expect(failed.text).toBe('Done.');
    expect(failed.research!.steps[0].result).toBe('could not be written');
    // findings that cannot be read just now: named as such, no brief asked, and the answer goes on
    const repo = memRepo(clock);
    const list = repo.list.bind(repo);
    repo.list = async (kind, dealId) => (kind === 'finding'
      ? { ok: false as const, error: { kind: 'unreachable' as const, message: 'The Punchlist folder cannot be read' } }
      : list(kind, dealId));
    const away = setup(helper, { d1: [FA] }, { repo, turn: catchUp });
    await deal(away.repo);
    expect(val(await away.ai.answer(ask('Catch me up'))).text).toBe('Done.');
    expect(away.turns[1].prompt).toContain('open findings:\nits findings could not be read just now.');
    expect(away.calls.some(isBrief)).toBe(false);
    // findings that drop out between the tool's read and the brief's own are reported
    const flaky = memRepo(clock);
    const flakyList = flaky.list.bind(flaky);
    let findingReads = 0;
    flaky.list = async (kind, dealId) => (kind === 'finding' && ++findingReads === 2
      ? { ok: false as const, error: { kind: 'unreachable' as const, message: 'The Punchlist folder cannot be read' } }
      : flakyList(kind, dealId));
    const dropped = setup(helper, { d1: [FA] }, { repo: flaky, turn: catchUp });
    await deal(dropped.repo);
    await finding(dropped.repo, 'f_1', 'Lock-up ratio differs from the term sheet');
    findingReads = 0;
    expect(val(await dropped.ai.answer(ask('Catch me up'))).text).toBe('Done.');
    const folderDown = 'the catch-up could not be written: The Punchlist folder cannot be read.';
    expect(dropped.turns[1].prompt).toContain(folderDown);
    // the service down while the brief is written: the answer says so, as for any tool
    const down = setup((c) => {
      if (!isBrief(c)) return helper(c);
      throw Object.assign(new Error('ECONNREFUSED'), { code: 'unreachable' });
    }, { d1: [FA] }, { turn: catchUp });
    await deal(down.repo);
    await finding(down.repo, 'f_1', 'Lock-up ratio differs from the term sheet');
    const r = await down.ai.answer(ask('Catch me up'));
    expect(!r.ok && r.error.kind).toBe('unreachable');
  });

  it('a deal whose findings and questions cannot be read just now is named as such, never searched as empty', async () => {
    const repo = memRepo(clock); const list = repo.list.bind(repo); let down = true;
    repo.list = async (kind, dealId) => (down && dealId === 'd1' && (kind === 'finding' || kind === 'question') ? { ok: false as const, error: { kind: 'unreachable' as const, message: 'The Punchlist folder cannot be read' } } : list(kind, dealId));
    const s = setup(helper, { d1: [FA] }, { repo, turn: (_c, n) => n === 1 ? { tool: 'search', what: 'all', query: 'lock-up ratio' } : { text: 'Done.', sources: [] } });
    await deal(s.repo); await finding(s.repo, 'f_1', 'Lock-up ratio differs from the term sheet');
    const r = val(await s.ai.answer(ask('What about the lock-up ratio?')));
    expect(s.turns[1].prompt).toContain('Findings in Project Proseware could not be read just now.'); expect(s.turns[1].prompt).toContain('Questions in Project Proseware could not be read just now.');
    expect(s.turns[1].prompt).not.toContain('none answers'); expect(s.turns[1].prompt).not.toContain('no question answers');
    expect(r.research!.steps[0].result).toContain('findings could not be read · questions could not be read');
    // asked across two deals, one of them unreadable: the hit in the other is given, and the step says some could not be read
    await deal(s.repo, 'd2', 'Project Wingtip'); val(await s.repo.transaction({ writes: [{ kind: 'finding', id: 'f_9', data: { id: 'f_9', dealId: 'd2', title: 'Lock-up ratio waived', workstream: 'Legal', status: 'open', body: ['Waived.'] }, expectedRev: null }], index: { dealId: 'd2', add: [{ kind: 'finding', id: 'f_9' }] } }));
    const u = setup(helper, { d1: [FA], d2: [OTHER] }, { repo, turn: (_c, n) => n === 1 ? { tool: 'search', what: 'findings', query: 'lock-up ratio' } : { text: 'Done.', sources: [] } });
    const both = val(await u.ai.answer({ message: 'What about the lock-up ratio?', history: [], model: 'thorough', dealIds: ['d1', 'd2'] }));
    expect(u.turns[1].prompt).toContain('Finding “Lock-up ratio waived”'); expect(u.turns[1].prompt).toContain('Findings in Project Proseware could not be read just now.');
    expect(both.research!.steps[0].result).toBe('1 finding · some could not be read');
    down = false; const t = setup(helper, { d1: [FA] }, { repo, turn: (_c, n) => n === 1 ? { tool: 'search', what: 'all', query: 'lock-up ratio' } : { text: 'Done.', sources: [] } });
    val(await t.ai.answer(ask('What about the lock-up ratio?'))); expect(t.turns[1].prompt).not.toContain('could not be read'); expect(t.turns[1].prompt).toContain('Finding “Lock-up ratio differs from the term sheet”');
  });

  it('stops at its ceiling of turns and answers with what it has; a search asked twice is not run twice', async () => {
    const s = setup(helper, undefined, { turns: 3, turn: (c, n) => (n < 3 ? { tool: 'search', what: 'documents', query: 'lock-up', notes: `Still looking ${n}.` } : c.prompt.includes('It is your last') ? { tool: 'search', query: 'more' } : {}) });
    const r = val(await s.ai.answer(ask('What is the margin?')));
    expect(s.turns.length).toBe(3); expect(s.turns[2].prompt).toContain('This is turn 3 of at most 3. It is your last: answer now from what you have, with no tool.');
    expect(s.turns[2].prompt).toContain('You searched documents for “lock-up” already');
    expect(s.calls).toHaveLength(1);
    expect(r.text).toBe('Still looking 2.');                                                                                               // it would not answer: its notes are what it has
  });

  it('a tool it does not have, or a search with no query, is told so; the service out of reach fails the answer as unreachable', async () => {
    const s = setup(helper, undefined, { turn: (_c, n) => (n === 1 ? { tool: 'browse', url: 'x' } : n === 2 ? { tool: 'search' } : { text: 'ok', sources: [] }) });
    val(await s.ai.answer(ask('lock-up'))); expect(s.turns[1].prompt).toContain('There is no tool "browse"'); expect(s.turns[2].prompt).toContain('You asked for a search without a query');
    const down = setup(helper, undefined, { turn: () => { throw Object.assign(new Error('down'), { code: 'unreachable' }); } });
    const d = await down.ai.answer(ask('lock-up')); expect(!d.ok && d.error.kind).toBe('unreachable');
  });
});

describe('a kept conversation', () => {
  it.each(['inline', 'native'] as const)('reuses an unread attachment handle on the next question in %s mode',
    async (toolCalls) => {
      const records = ['office', 'laptop'].map((install, index) =>
        doc(220 + index, 'SPA.pdf', { folder: ATTACHED, rel: `d1/${install}/file.pdf` }));
      let handle: string | undefined;
      const s = setup((call) => {
        if (call.files.length > 1) throw tooLong('one document per call');
        return { text: '', sources: [] };
      }, { d1: records }, {
        talks: true,
        toolCalls,
        turn: (call, turn) => {
          if (turn === 1) return searchFor('SPA');
          if (turn === 2) {
            handle = /Not opened [^\n]+Attachments\/SPA\.pdf \(id: ([^)]+)\)/.exec(call.prompt)?.[1];
            return { text: 'One attachment remains unread.', sources: [] };
          }
          if (call.prompt.includes(`${handle}: Attachments/SPA.pdf`)) {
            return { text: 'I read the other attachment. [1]', sources: [{ doc: handle, page: 1 }] };
          }
          return { tool: 'read', docs: [handle] };
        },
      });
      const one = val(await s.ai.answer(ask('What does the SPA say?')));
      expect(s.calls.slice(0, 2).map((call) => call.files.length)).toEqual([2, 1]);
      expect(handle).toMatch(/^doc_/);
      const thread = modelThreadSchema.parse(one.thread);
      expect(thread.opened.map((doc) => doc.docId)).not.toContain(handle);
      const reply = await s.ai.answer(ask('Now read the other attachment.', { thread }));
      expect(s.turns.slice(2).some((call) => call.prompt.includes('which you were not given'))).toBe(false);
      const two = val(reply);
      expect(two.thread!.id).toBe(thread.id);
      expect(two.sources.map((source) => source.docId)).toEqual([handle]);
    });

  /** searches once, then answers; the answer names the turn it came on */
  const twoTurns = (c: Call) => (c.prompt.includes('You searched documents for “ratio”') ? { text: 'It is 1.25x.', sources: [] } : { tool: 'search', what: 'documents', query: 'ratio', notes: 'looking' });
  const reader = (c: Call) => ({
    text: listedIds(c)
      .map((id, i) => `Found in ${id}. [${i + 1}]`)
      .join(' '),
    sources: listedIds(c).map((doc, i) => ({ doc, page: 1, quote: `words ${i + 1}` })),
  });
  const said = (list: string[]) => list.flatMap((text, i) => [{ role: 'me' as const, text }, { role: 'ai' as const, text: `Answer ${i + 1}` }]);

  it('a chat is one conversation on the service: a later turn sends only what is new, and the next question carries it on, numbering documents on', async () => {
    const s = setup(reader, undefined, { talks: true, turn: twoTurns });
    const one = val(await s.ai.answer(ask('What is the lock-up?')));
    expect(one.thread).toMatchObject({ id: 'conv_1', model: 'thorough' });
    expect(one.thread!.opened.length).toBeGreaterThan(0);
    expect(one.thread!.transcript).toBeUndefined();
    expect(s.turns[0].prompt).toContain('Question: What is the lock-up?'); expect(s.turns[1].prompt).not.toContain('Question:');          // the second turn is only what is new
    expect(s.turns[1].prompt).toMatch(/^You searched documents for “ratio”\./); expect(s.turns[1].prompt).not.toContain('Your notes so far');
    const two = val(await s.ai.answer(ask('And the margin?', { history: said(['What is the lock-up?']), thread: one.thread })));
    expect(s.svc.conversations.size).toBe(1); expect(two.thread!.id).toBe('conv_1');                                                             // carried on, not started again
    expect(s.turns[2].prompt).toContain('Question: And the margin?'); expect(s.turns[2].prompt).not.toContain('Earlier in this conversation');    // the service has what was said
    expect(two.thread!.opened.slice(0, one.thread!.opened.length)).toEqual(one.thread!.opened);
    expect(two.thread!.tokens).toBeGreaterThan(one.thread!.tokens);
  });

  it('an answer naming a question id that is not on the deal is a failed reply, asked again (#1105)', async () => {
    const revenue = qid(3);
    const fell = { n: 3, status: 'answered', text: 'How did revenue move?', response: 'It fell.' };
    const said = (id: string) => ({ text: `Response ${id} says revenue fell.`, sources: [] });
    // the search shows the model Q3; naming Q99, which is on no deal, fails the reply
    const search = searchFor('revenue move', 'qa');
    const s = setup(reader, undefined, { turn: (_c, n) => (n === 1 ? search : said(n === 2 ? qid(99) : revenue)) });
    await deal(s.repo);
    val(await question(s.repo, revenue, fell));
    expect(val(await s.ai.answer(ask('How did revenue move?'))).text).toBe('The response to Q3 says revenue fell.');
    expect(s.turns.length).toBe(3);
    expect(s.turns[2].prompt).toBe(s.turns[1].prompt + NAMED_UNGIVEN(qid(99)));
    // still naming it when its tries run out: a failed answer, never shown with the id in it
    const still = setup(reader, undefined, { turn: (_c, n) => (n === 1 ? search : said(qid(99))) });
    await deal(still.repo);
    val(await question(still.repo, revenue, fell));
    expect((await still.ai.answer(ask('How did revenue move?'))).ok).toBe(false);
    expect(still.turns.length).toBe(4);
  });

  it('an answer naming a question on the deal that the model was never shown is asked again (#1665)', async () => {
    const revenue = qid(3);
    const fell = { n: 3, status: 'answered', text: 'How did revenue move?', response: 'It fell.' };
    const said = (n: number) => (n === 1 ? `Response ${revenue} says it fell.` : 'It fell.');
    const turn = (_c: Call, n: number) => ({ text: said(n), sources: [] });
    const s = setup(reader, undefined, { turn });
    await deal(s.repo);
    val(await question(s.repo, revenue, fell));
    expect(val(await s.ai.answer(ask('How did revenue move?'))).text).toBe('It fell.');
    expect(s.turns.length).toBe(2);
    expectAskedAgainNaming(s.turns[0].prompt, s.turns[1].prompt, revenue);
  });

  it('a kept conversation turn naming a question id not on the deal is asked in a new one (#1105)', async () => {
    const revenue = qid(3);
    const fell = { n: 3, status: 'answered', text: 'How did revenue move?', response: 'It fell.' };
    const named = (n: number) => (n === 3 ? qid(99) : revenue);
    const turn = (_c: Call, n: number) => (n === 1
      ? searchFor('revenue move', 'qa') : { text: `Response ${named(n)} says it fell.`, sources: [] });
    const s = setup(reader, undefined, { talks: true, turn });
    await deal(s.repo);
    val(await question(s.repo, revenue, fell));
    const one = val(await s.ai.answer(ask('How did revenue move?')));
    // the first answer's search showed the model Q3: the thread keeps that, so the next answer may name it
    expect(one.thread!.questions).toEqual([revenue]);
    const later = { history: said(['How did revenue move?']), thread: one.thread };
    const two = val(await s.ai.answer(ask('And since?', later)));
    expect(two.text).toBe('The response to Q3 says it fell.');
    expect(s.turns.length).toBe(4);
    expect(s.svc.conversations.size).toBe(2);
    // the new conversation's turn says which id was wrong; the failed turn before it does not (#1665)
    expect(s.turns[3].prompt).toContain(NAMED_UNGIVEN(qid(99)));
    expect(s.turns[2].prompt).not.toContain('which you were not given');
  });

  it('each try in a new conversation names only the id its own last reply got wrong (#1665)', async () => {
    const revenue = qid(3);
    const fell = { n: 3, status: 'answered', text: 'How did revenue move?', response: 'It fell.' };
    const named = (n: number) => ({ 3: qid(99), 4: qid(98) })[n] ?? revenue;
    const turn = (_c: Call, n: number) => (n === 1
      ? searchFor('revenue move', 'qa') : { text: `Response ${named(n)} says it fell.`, sources: [] });
    const s = setup(reader, undefined, { talks: true, turn });
    await deal(s.repo);
    val(await question(s.repo, revenue, fell));
    const one = val(await s.ai.answer(ask('How did revenue move?')));
    const later = { history: said(['How did revenue move?']), thread: one.thread };
    val(await s.ai.answer(ask('And since?', later)));
    expect(s.turns[3].prompt).toContain(NAMED_UNGIVEN(qid(99)));
    expect(s.turns[4].prompt).toContain(NAMED_UNGIVEN(qid(98)));
    expect(s.turns[4].prompt).not.toContain(qid(99));
  });

  it('a question is shown by its id on every turn, and named by its number when answered (#1105)', async () => {
    const revenue = qid(3);
    const turn = (_c: Call, n: number) => n === 1
      ? searchFor('revenue move', 'qa')
      : { text: `Response ${revenue} still stands; the tariff is R1.2 billion.`, sources: [] };
    const s = setup(reader, undefined, { talks: true, turn });
    await deal(s.repo);
    const fell = { n: 3, status: 'answered', text: 'How did revenue move?', response: 'It fell.' };
    val(await question(s.repo, revenue, fell));
    const one = val(await s.ai.answer(ask('How did revenue move?')));
    expect(one.text).toBe('The response to Q3 still stands; the tariff is R1.2 billion.');
    expect(s.turns[1].prompt).toContain(`${revenue} · Answered\nQuestion: How did revenue move?`);
    expect(s.turns[1].prompt).not.toMatch(/^[QR]\d+ · |Response to [QR]\d/m);
    const data = { id: revenue, dealId: 'd1', ...fell, n: 4 };
    const renumbered = { kind: 'question' as const, id: revenue, data, expectedRev: 1 };
    val(await s.repo.transaction({ writes: [renumbered] }));
    const later = { history: said(['How did revenue move?']), thread: one.thread };
    const two = val(await s.ai.answer(ask('Was the tariff reset?', later)));
    expect(two.text).toBe('The response to Q4 still stands; the tariff is R1.2 billion.');
  });

  it('a full conversation is compacted: the conversation so far goes in a transcript file, attached to a new one, and the last transcript is deleted', async () => {
    const s = setup(reader, undefined, { talks: true, turn: twoTurns, compactAt: 20_000 });
    const one = val(await s.ai.answer(ask('What is the lock-up?')));
    const two = val(await s.ai.answer(ask('And the margin?', { history: said(['What is the lock-up?']), thread: { ...one.thread!, tokens: 20_000 } })));
    expect(two.thread!.id).toBe('conv_2'); const file = two.thread!.transcript!; expect(s.svc.files.get(file)!.name).toMatch(/^conversation-[0-9a-z]+\.txt$/);
    expect(new TextDecoder().decode(s.svc.files.get(file)!.bytes)).toMatch(fencedPattern('Answer 1'));
    expect(s.svc.files.get(file)).toHaveProperty('transcript', true);
    expect(s.turns[2].files.map((f) => f.id)).toContain(file); expect(s.turns[2].prompt).toContain('Earlier in this conversation:\nPerson: What is the lock-up?'); expect(s.turns[2].prompt).toContain('in the attached transcript');
    expect(s.turns[3].files.map((f) => f.id)).not.toContain(file);                                                                                 // the conversation keeps it: not sent again
    const three = val(await s.ai.answer(ask('And the tenor?', { history: said(['What is the lock-up?', 'And the margin?']), thread: { ...two.thread!, tokens: 30_000 } })));
    expect(three.thread!.transcript).not.toBe(file); expect(s.svc.removed).toEqual([file]);                                                       // the new transcript holds it all
  });

  it('a conversation the service no longer has, or one on another model, is started again from its transcript', async () => {
    const s = setup(reader, undefined, { talks: true, turn: twoTurns });
    const gone = val(
      await s.ai.answer(
        ask('And the margin?', {
          history: said(['What is the lock-up?']),
          thread: {
            id: 'conv_9',
            model: 'thorough',
            tokens: 100,
            opened: [
              { dealId: 'd1', docId: FA.docId },
              { dealId: 'd1', docId: 'deleted' },
            ],
          },
        }),
      ),
    );
    // what it opened is kept
    expect(gone.thread!.id).toBe('conv_1');
    expect(gone.thread!.transcript).toBeTruthy();
    expect(gone.thread!.opened[0]).toEqual({ dealId: 'd1', docId: FA.docId });
    // a document no longer here is kept with it
    expect(gone.thread!.opened.at(-1)).toEqual({ dealId: 'd1', docId: 'deleted' });
    const other = val(await s.ai.answer(ask('And the tenor?', { model: 'standard', history: said(['What is the lock-up?', 'And the margin?']), thread: gone.thread })));
    expect(other.thread).toMatchObject({ id: 'conv_2', model: 'standard' }); expect(s.svc.removed).toEqual([gone.thread!.transcript]);
  });

  it('a thread kept without its opened documents is no thread: a new one starts from the history (#1162)', async () => {
    const s = setup(reader, undefined, { talks: true, turn: twoTurns });
    const one = val(await s.ai.answer(ask('What is the lock-up?')));
    const { opened: _opened, ...older } = one.thread!;
    const later = { history: said(['What is the lock-up?']), thread: older as never };
    const two = val(await s.ai.answer(ask('And the margin?', later)));
    expect(two.thread!.id).toBe('conv_2');
    expect(two.thread!.transcript).toBeTruthy();
    expect(s.turns[2].prompt).toContain('Earlier in this conversation:\nPerson: What is the lock-up?');
  });

  it('a kept conversation citing a document it opened before, since gone, keeps its answer and drops that citation '
    + '(#1162)', async () => {
    const GONE = `doc_${'9'.repeat(24)}`;
    const cites = (c: Call) => (c.prompt.includes('And the margin?')
      ? { text: `The margin was 2.25% in ${GONE}. [1]`, sources: [{ doc: GONE, page: 2 }] }
      : twoTurns(c));
    const s = setup(reader, undefined, { talks: true, turn: cites });
    const one = val(await s.ai.answer(ask('What is the lock-up?')));
    const thread = { ...one.thread!, opened: [...one.thread!.opened, { dealId: 'd1', docId: GONE }] };
    const later = { history: said(['What is the lock-up?']), thread };
    const two = await s.ai.answer(ask('And the margin?', later));
    expect(two).toMatchObject({ ok: true });
    expect(val(two).text).toContain('The margin was 2.25%');
    expect(val(two).sources).toEqual([]);
    expect(val(two).thread!.opened).toContainEqual({ dealId: 'd1', docId: GONE });
  });

  it('a chat reply whose JSON repair names a question id on no deal is never shown (#1105)', async () => {
    const repaired = { text: `It is 1.25x, per ${qid(99)}.`, sources: [] };
    const turn = (c: Call) => (c.prompt.startsWith('Your reply cannot be read') ? repaired : 'I think it is 1.25x');
    const s = setup(reader, undefined, { talks: true, turn });
    const r = await s.ai.answer(ask('What is the lock-up?'));
    expect(JSON.stringify(r)).not.toContain(qid(99));
  });

  it('a reply that cannot be read is sent back once in the same conversation, to be put right', async () => {
    const s = setup(reader, undefined, { talks: true, turn: (c) => (c.prompt.startsWith('Your reply cannot be read') ? { text: 'It is 1.25x.', sources: [] } : 'I think it is 1.25x') });
    const r = val(await s.ai.answer(ask('What is the lock-up?')));
    expect(r.text).toBe('It is 1.25x.'); expect(s.svc.conversations.size).toBe(1); expect(s.svc.conversations.get('conv_1')!.said[2]).toMatch(/^Your reply cannot be read as one JSON object/);
    expect(s.usage.flatMap((u) => u.calls).some((c) => c.kind === 'fix' && c.model === 'thorough')).toBe(true);                                               // counted for the usage log as a repair
  });

  /** what the agent sent to the service's converse, turn by turn */
  const spied = (s: ReturnType<typeof setup>) => { const seen: ConverseInput[] = []; const was = s.svc.converse.bind(s.svc); s.svc.converse = (i) => { seen.push(i); return was(i); }; return seen; };

  it('hybrid: search, read and answer go as tools, and a tool\'s result goes back in the next message', async () => {
    const s = setup(reader, undefined, { talks: true, turn: twoTurns, toolCalls: 'hybrid' }); const seen = spied(s);
    const r = val(await s.ai.answer(ask('What is the lock-up?')));
    const tools = ['search', 'read', 'folder', 'brief', 'add_questions', 'answer'];
    expect(seen.map((i) => i.tools?.map((t) => t.name))).toEqual([tools, tools]);
    expect(seen.every((i) => !i.results)).toBe(true);
    expect(seen[1].prompt).toMatch(/^You searched documents for “ratio”\./); expect(r.text).toBe('It is 1.25x.');
  });

  it.each(['native', 'hybrid'] as const)('%s: the brief tool is called and its result goes back', async (toolCalls) => {
    const isBrief = (c: Call) => c.prompt.includes('These are the open findings on a deal');
    const catchUp = (_c: Call, n: number) => (n === 1 ? { tool: 'brief' } : { text: 'Done.', sources: [] });
    const s = setup((c) => (isBrief(c) ? { paragraphs: ['Lock-up first.'] } : reader(c)), undefined,
      { talks: true, turn: catchUp, toolCalls });
    const seen = spied(s);
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Lock-up ratio differs from the term sheet');
    expect(val(await s.ai.answer(ask('Catch me up'))).text).toBe('Done.');
    // native: as the call's result; hybrid: in the next message
    const told = toolCalls === 'native' ? seen[1].results![0].text : seen[1].prompt;
    expect(told).toMatch(fenced('Lock-up first.'));
  });

  const modes = ['inline', 'hybrid', 'native'] as const;
  it.each(modes)('%s: an offer the answer makes is passed on as given (#1054)', async (toolCalls) => {
    const offer = { action: 'open page', deal: 'Kestrel', page: 'qa' };
    const offering = () => ({ text: 'Opening it.', sources: [], offer });
    const s = setup(reader, undefined, { talks: true, turn: offering, toolCalls });
    const seen = spied(s);
    const r = val(await s.ai.answer(ask('Take me to the Kestrel Q&A')));
    expect(r.text).toBe('Opening it.'); expect(r.offer).toEqual(offer);
    if (toolCalls === 'inline') expect(seen[0].system).toContain('"offer": {"action": "new deal" | "open page"');
    else expect(seen[0].tools!.find((t) => t.name === 'answer')!.parameters.properties).toHaveProperty('offer');
    const plain = () => ({ text: 'It is 1.25x.', sources: [] });
    const none = setup(reader, undefined, { talks: true, turn: plain, toolCalls });
    expect(val(await none.ai.answer(ask('What is the lock-up?')))).not.toHaveProperty('offer');
  });

  it('native: a result goes back as its call\'s result, and the next question answers the last call first; a model that refuses tool results steps down to hybrid in the same conversation', async () => {
    const s = setup(reader, undefined, { talks: true, turn: twoTurns, toolCalls: 'native' }); const seen = spied(s);
    const one = val(await s.ai.answer(ask('What is the lock-up?')));
    expect(seen[0].tools!.map((t) => t.name)).toEqual(['search', 'read', 'folder', 'brief', 'add_questions', 'answer']);
    expect(seen[0].system).toMatch(/^You are researching .*call one tool: search, read, folder, brief, add_questions or answer\./s);
    expect(seen[0].results).toBeUndefined();
    expect(seen[1].results).toHaveLength(1);
    expect(seen[1].results![0].text).toMatch(/^You searched documents for “ratio”\./);
    expect(seen[1].prompt).toMatch(/This is turn 2 of at most \d+\.$/);
    expect(one.text).toBe('It is 1.25x.'); expect(one.thread!.call).toMatch(/^call_/);
    val(await s.ai.answer(ask('And the margin?', { history: said(['What is the lock-up?']), thread: one.thread })));
    expect(seen[2].results).toEqual([{ id: one.thread!.call, text: 'The answer was shown to the person.' }]); expect(seen[2].prompt).toContain('Question: And the margin?');
    const n = setup(reader, undefined, { talks: true, turn: twoTurns, toolCalls: 'native' }); n.svc.noToolResults = true; const asked = spied(n);
    const two = val(await n.ai.answer(ask('What is the lock-up?'))); expect(two.text).toBe('It is 1.25x.');
    expect(asked.map((i) => [!!i.tools, !!i.results, i.conversation ?? null])).toEqual([[true, false, null], [true, true, 'conv_1'], [true, false, 'conv_1']]);   // refused, then sent as a message
    expect(asked[2].prompt).toMatch(/^You searched documents for “ratio”\./);
    val(await n.ai.answer(ask('And the margin?', { history: said(['What is the lock-up?']), thread: two.thread })));   // refused again: hybrid from now on
    const at = asked.length; val(await n.ai.answer(ask('And the tenor?'))); expect(asked.slice(at).some((i) => i.results)).toBe(false);
  });

  it('a model that refuses tool calls steps down to the JSON block in a new conversation, and stays there; the block is the default', async () => {
    const s = setup(reader, undefined, { talks: true, turn: twoTurns, toolCalls: 'hybrid' }); s.svc.noTools = true; const seen = spied(s);
    const one = val(await s.ai.answer(ask('What is the lock-up?')));
    expect(one.text).toBe('It is 1.25x.'); expect(seen.map((i) => !!i.tools)).toEqual([true, false, false]); expect(seen[1].conversation).toBeUndefined(); expect(seen[1].system).toContain('reply with one JSON object');
    val(await s.ai.answer(ask('And the margin?', { history: said(['What is the lock-up?']), thread: one.thread }))); expect(seen.slice(3).some((i) => i.tools)).toBe(false);   // remembered for that model
    const inline = setup(reader, undefined, { talks: true, turn: twoTurns }); const asked = spied(inline);   // the control file's default: inline
    val(await inline.ai.answer(ask('What is the lock-up?'))); expect(asked.some((i) => i.tools)).toBe(false); expect(asked.length).toBe(2);
  });

  it('a passing failure on a later turn is asked again as a new conversation, in full, and the answer still comes (decisions: Retries)', async () => {
    for (const toolCalls of ['inline', 'hybrid'] as const) {
      let failed = false;
      const s = setup(reader, undefined, { talks: true, toolCalls, turn: (c, n) => { if (n === 2 && !failed) { failed = true; throw Object.assign(new Error('said 500: internal'), { status: 500 }); } return twoTurns(c); } }); const seen = spied(s);
      const r = val(await s.ai.answer(ask('What is the lock-up?')));
      expect(r.text).toBe('It is 1.25x.');
      expect(seen.map((i) => i.conversation ?? null)).toEqual([null, 'conv_1', null]);   // the failed turn is not sent into conv_1 again
      expect(seen[2].prompt).toContain('You searched documents for “ratio”');           // asked in full in the new one
    }
    // a failure that goes on is shown once the turn has had its three tries: one in the conversation, two in the new one
    const down = setup(reader, undefined, { talks: true, turn: (c, n) => { if (n >= 2) throw Object.assign(new Error('said 500: internal'), { status: 500 }); return twoTurns(c); } }); const tried = spied(down);
    const d = await down.ai.answer(ask('What is the lock-up?')); expect(d.ok).toBe(false); expect(tried.length).toBe(4);   // the first turn, then the failing turn's three tries
  });

  it('an empty reply on a later turn is asked again as a new conversation, in every way of calling tools, and the answer still comes', async () => {
    for (const toolCalls of ['inline', 'hybrid', 'native'] as const) {
      let empty = false;
      const s = setup(reader, undefined, { talks: true, toolCalls, turn: (c, n) => { if (n === 2 && !empty) { empty = true; return ''; } return twoTurns(c); } }); const seen = spied(s);
      const r = val(await s.ai.answer(ask('What is the lock-up?')));
      expect(r.text).toBe('It is 1.25x.'); expect(seen.map((i) => i.conversation ?? null)).toEqual([null, 'conv_1', null]);
      expect(seen[2].prompt).toContain('You searched documents for “ratio”');
    }
  });

  it('with retries off, a failed later turn is not asked again as a new conversation', async () => {
    const failing = (c: Call, n: number) => { if (n >= 2) throw Object.assign(new Error('said 500: internal'), { status: 500 }); return twoTurns(c); };
    const off = setup(reader, undefined, { talks: true, retry: { retries: 0, sleep: async () => {} }, turn: failing }); const sent = spied(off);
    expect((await off.ai.answer(ask('What is the lock-up?'))).ok).toBe(false); expect(sent.map((i) => i.conversation ?? null)).toEqual([null, 'conv_1']);
  });

  it('an outage that begins on a turn of tool results gives it 3 tries in all: the results, the step down, one new conversation', async () => {
    const s = setup(reader, undefined, { talks: true, toolCalls: 'native', turn: (c, n) => { if (n >= 2) throw Object.assign(new Error('said 500: internal'), { status: 500 }); return twoTurns(c); } }); const seen = spied(s);
    expect((await s.ai.answer(ask('What is the lock-up?'))).ok).toBe(false);
    expect(seen.map((i) => [!!i.results, i.conversation ?? null])).toEqual([[false, null], [true, 'conv_1'], [false, 'conv_1'], [false, null]]);
  });

  it('a later turn asked again as a new conversation waits as a retry does: 2 seconds, then 4', async () => {
    const waits: number[] = [];
    const s = setup(reader, undefined, { talks: true, retry: { sleep: async (ms) => { waits.push(ms); } }, turn: (c, n) => { if (n >= 2) throw Object.assign(new Error('said 500: internal'), { status: 500 }); return twoTurns(c); } });
    expect((await s.ai.answer(ask('What is the lock-up?'))).ok).toBe(false); expect(waits).toEqual([2000, 4000]);
  });

  it('one 500 on a turn of tool results moves only that answer to hybrid; the model stays native until it happens again', async () => {
    const s = setup(reader, undefined, { talks: true, toolCalls: 'native', turn: twoTurns });
    let failNext = true; const was = s.svc.converse.bind(s.svc); s.svc.converse = (i) => { if (i.results?.length && failNext) { failNext = false; return Promise.reject(Object.assign(new Error('said 500: internal'), { status: 500 })); } return was(i); };
    const seen = spied(s);
    const one = val(await s.ai.answer(ask('What is the lock-up?'))); expect(one.text).toBe('It is 1.25x.');
    expect(seen.map((i) => [!!i.results, i.conversation ?? null])).toEqual([[false, null], [true, 'conv_1'], [false, 'conv_1']]);   // this answer: sent again as a message
    let before = seen.length; val(await s.ai.answer(ask('What is the tenor?'))); expect(seen.slice(before).some((i) => i.results)).toBe(true);   // the next one: native again
    failNext = true; val(await s.ai.answer(ask('And the margin?'))); expect(failNext).toBe(false);
    before = seen.length; val(await s.ai.answer(ask('And the tenor?'))); expect(seen.slice(before).some((i) => i.results)).toBe(true);   // native took results since: that one is forgotten
    failNext = true; val(await s.ai.answer(ask('And the margin?'))); expect(failNext).toBe(false);
    failNext = true; val(await s.ai.answer(ask('And the margin?'))); expect(failNext).toBe(false);   // two in a row
    before = seen.length; val(await s.ai.answer(ask('And the fees?'))); expect(seen.slice(before).some((i) => i.results)).toBe(false);   // twice: hybrid for the run
  });

  it('only a refusal of the way tools are called steps down: any other error on a turn with tools fails the turn as it is', async () => {
    const s = setup(reader, undefined, { talks: true, toolCalls: 'hybrid', turn: () => { throw Object.assign(new Error('said 500: internal'), { status: 500 }); } }); const seen = spied(s);
    const r = await s.ai.answer(ask('What is the lock-up?')); expect(!r.ok && r.error.kind).toBe('failed'); expect(seen.map((i) => !!i.tools)).toEqual([true, true, true]);   // asked again as it was (decisions: Retries), never without tools
  });

  it('without conversations on the service, each turn is asked afresh with the last messages as text, and no thread goes back', async () => {
    const s = setup(reader, undefined, { turn: twoTurns });
    const r = val(await s.ai.answer(ask('And the margin?', { history: said(['What is the lock-up?']) })));
    expect(r.thread).toBeUndefined(); expect(s.turns[1].prompt).toContain('Earlier in this conversation:\nPerson: What is the lock-up?'); expect([...s.svc.files.values()].some((f) => f.name.startsWith('conversation-'))).toBe(false);
  });
});

describe('drafts, reassessments, the brief, the import layout and whether an answer addresses a question', () => {
  it('a draft is found only with a document behind it', async () => {
    const found = setup((c) => ({ status: 'found', text: 'The credit agreement sets it at 1.25x. [1]', sources: [{ doc: tag(c, FA), page: 14 }] }));
    expect(val(await found.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'Confirm the lock-up ratio.' }))).toEqual({ status: 'found', text: 'The credit agreement sets it at 1.25x. [1]', sources: [{ doc: 'Credit Agreement.pdf', loc: 'p. 14', docId: FA.docId }] });
    expect(found.calls.map((c) => c.model)).toEqual(['standard']);                                                                                      // routed: not the model the person chose for conversations
    for (const reply of [
      { status: 'none' },
      { status: 'found', text: 'It is 1.25x.', sources: [] },
      { status: 'found', text: 'It is 1.25x. [1]', sources: [{ doc: FA.docId, page: 999 }] },
    ])
      expect(
        val(
          await setup(() => reply).ai.draft({
            dealId: 'd1',
            questionId: 'q_1',
            questionText: 'Confirm the lock-up ratio.',
          }),
        ),
      ).toEqual({ status: 'none', text: '', sources: [] });
    const empty = setup(() => ({}), {}); expect(val(await empty.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'x' })).status).toBe('none'); expect(empty.calls.length).toBe(0);
  });

  it('a person’s choice of model is never changed: a chat answer that cannot be read fails on the model they chose; a draft is sent back to the standard model once, then the thorough one', async () => {
    const s = setup(() => 'I am sorry, I cannot'); const a = await s.ai.answer(ask('lock-up', { model: 'fast' })); expect(!a.ok && a.error.kind).toBe('failed');
    const d = await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'Confirm the lock-up ratio.' }); expect(!d.ok && d.error.kind).toBe('failed');
    expect(s.turns.map((c) => c.model)).toEqual(['fast']);
    expect(s.calls.map((c) => c.model)).toEqual(['standard', 'standard', 'thorough']);
  });

  it('a draft is asked for under 29,490 characters, and one that runs over is sent back to be cut down', async () => {
    const s = setup((c, n) => (n === 1 ? { status: 'found', text: 'x'.repeat(31_000), sources: [] } : { status: 'found', text: 'Shorter.', sources: [] }));
    await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'Confirm the lock-up ratio.' });
    expect(s.calls[0].system ?? s.calls[0].prompt).toMatch(/29,490 characters/);
    expect(s.calls.length).toBe(2);
    expect(s.calls[1].prompt).toMatch(/"text" must be under 29,490 characters/);
  });

  const title =
    'a draft or a reassessment resting only on a blackline ' +
    'not shown to be against this deal’s draft is not offered';
  it(title, async () => {
    const BLU = doc(88, 'Credit Agreement (blackline).pdf', { summary: 'Lock-up ratio changes.' });
    const only = setup(
      (c) => ({ status: 'found', text: 'It is 1.10x. [1]', sources: [{ doc: tag(c, BLU), page: 2 }] }),
      { d1: [FA, BLU] },
    );
    expect(val(await only.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'Confirm the lock-up ratio.' }))).toEqual({ status: 'none', text: '', sources: [] });
    const both = setup(
      (c) => ({
        status: 'found',
        text: 'It is 1.25x [1], and moved from 1.10x. [2]',
        sources: [{ doc: tag(c, FA), page: 14 }, { doc: tag(c, BLU), page: 2 }],
      }),
      { d1: [FA, BLU] },
    );
    expect(val(await both.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'Confirm the lock-up ratio.' })).status).toBe('found');
    const re = setup(
      (c) => ({ body: ['It moved from 1.10x. [1]'], sources: [{ doc: tag(c, BLU), page: 2 }] }),
      { d1: [FA, BLU] },
    );
    await deal(re.repo);
    await finding(re.repo, 'f_1', 'Lock-up differs', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
    const r = await re.ai.reassess({ dealId: 'd1', findingId: 'f_1' }); expect(!r.ok && r.error.kind).toBe('failed');
  });
  it('a reassessment reads the finding’s own documents with the standard model, and comes back as paragraphs', async () => {
    const s = setup((c) => ({ body: ['The draft still has 1.25x. [1]', 'The term sheet has 1.30x. [2]'], sources: [{ doc: tag(c, FA), page: 14 }, { doc: tag(c, TS), page: 3 }] })); await deal(s.repo);
    await finding(s.repo, 'f_1', 'Lock-up differs', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }, { doc: TS.name, loc: 'p. 3', docId: TS.docId }] });
    expect(val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }))).toEqual({ body: ['The draft still has 1.25x. [1]', 'The term sheet has 1.30x. [2]'], sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }, { doc: TS.name, loc: 'p. 3', docId: TS.docId }] });
    expect(s.calls.map((c) => c.model)).toEqual(['standard']); expect(s.calls[0].prompt).toContain('Title: Lock-up differs');
    const none = await s.ai.reassess({ dealId: 'd1', findingId: 'f_9' }); expect(!none.ok && none.error.kind).toBe('notFound');
  });

  it('the deal memo groups related findings into risks and writes each key risk up from its findings’ documents', async () => {
    const isRate = (c: Call) => c.prompt.startsWith('Rate each of these open findings');
    const isGroup = (c: Call) => c.prompt.startsWith('These are the open findings on a deal, each with');
    const isRisk = (c: Call) => c.prompt.includes('Write up this risk on the deal');
    const isSummary = (c: Call) => c.prompt.includes('Write the summary of a deal memo');
    const risk = (advise: (n: number) => boolean) => { let n = 0; return (c: Call) => (++n, { paragraphs: [`Draft 3 sets the lock-up at 1.25x over six months, f_2 says. [1] The signed term sheet has 1.30x over twelve. [2]${advise(n) ? ' The lenders should insist on 1.30x.' : ''}`], sources: [{ doc: tag(c, FA), page: 14 }, { doc: tag(c, TS), page: 3 }] }); };
    const make = async (write: (c: Call) => unknown) => {
      const s = setup((c) => (isRate(c) ? { ratings: [{ id: 'f_1', rating: 'High' }, { id: 'f_2', rating: 'Medium' }, { id: 'f_3', rating: 'Low' }] }
        : isGroup(c)
          ? { risks: [{ title: 'Distribution terms differ from the term sheet (f_1)', findings: ['f_1', 'f_2'] }] }
        : isRisk(c) ? write(c) : isSummary(c) ? { paragraphs: ['A project. [1]'], sources: [] } : 'I cannot say'));
      await deal(s.repo);
      await finding(s.repo, 'f_1', 'Lock-up ratio differs', { body: ['1.25x against 1.30x. [1]'], sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
      await finding(s.repo, 'f_2', 'Test period is shorter', { workstream: 'Financial', body: ['Six months against twelve. [1]'], sources: [{ doc: TS.name, loc: 'p. 3', docId: TS.docId }] });
      await finding(s.repo, 'f_3', 'Notice address differs');
      val(await question(s.repo, 'q_12', { n: 12, text: 'Which lock-up ratio was agreed?', response: 'The agreed ratio is 1.25x.', respondedBy: 'Sponsor counsel', responded: '2026-11-10', linkedFinding: 'f_1' }));
      return s;
    };
    const s = await make(risk(() => false)); const m = val(await s.ai.memo!('d1'));
    // one risk of the two open findings named, no id in its words; the finding no group named is a risk of its own,
    // not written up
    expect(m.risks).toEqual([
      { title: 'Distribution terms differ from the term sheet', findings: ['f_1', 'f_2'], body: ['Draft 3 sets the lock-up at 1.25x over six months, this finding says. [1] The signed term sheet has 1.30x over twelve. [2]'], sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }, { doc: TS.name, loc: 'p. 3', docId: TS.docId }] },
      { title: 'Notice address differs', findings: ['f_3'] },
    ]);
    const asked = s.calls.filter(isRisk); expect(asked.length).toBe(1); expect(asked[0].model).toBe('standard');
    expect(asked[0].prompt).toContain('- Lock-up ratio differs (Legal): 1.25x against 1.30x.'); expect(asked[0].prompt).toContain('- Test period is shorter (Financial): Six months against twelve.');
    expect(asked[0].prompt).toContain('no next steps');
    // answered replies are not shown: no response, question or responder reaches the write-up
    for (const t of ['The agreed ratio is 1.25x', 'Which lock-up ratio was agreed', 'Sponsor counsel', 'Q12', 'response to']) expect(asked[0].prompt).not.toContain(t); expect(sentNames(asked[0])).toEqual(expect.arrayContaining([FA.name, TS.name]));   // the findings' own documents are read
    // a write-up is kept as the model wrote it, whatever words it uses: nothing is sent back for saying what
    // lenders should do
    const said = await make(risk(() => true));
    const kept = val(await said.ai.memo!('d1')).risks![0];
    expect(kept.body![0]).toContain('The lenders should insist on 1.30x.');
    expect(said.calls.filter(isRisk).map((c) => c.model)).toEqual(['standard']);
  });

  it('the thorough model is a fallback only: it is asked after the standard model has failed twice, and once', async () => {
    const good = (c: Call) => ({ body: ['Still 1.25x. [1]'], sources: [{ doc: tag(c, FA), page: 14 }] });
    for (const bad of ['I am sorry, I cannot', { body: [] }, { text: 'not the shape asked for' }]) {
      const once = setup((c, n) => (n === 1 ? bad : good(c))); await deal(once.repo); await finding(once.repo, 'f_1', 'Lock-up differs', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
      expect(val(await once.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).body).toEqual(['Still 1.25x. [1]']); expect(once.calls.map((c) => c.model)).toEqual(['standard', 'standard']);   // one failure: the standard model again, not a dearer one
      // what could be read is sent back with what is wrong with it; what could not be read at all is simply asked again
      const putRight = 'That cannot be used: "body" has no paragraphs in it, or is over 29,490 characters. '
        + 'Send the whole reply again, put right.';
      const replied = `${once.calls[0].prompt}\n\nYou replied:\n`;
      const sent = once.calls[1].prompt;
      const body = typeof bad === 'object' && 'body' in bad;
      if (body) expect(sent.startsWith(replied) && fenced('{"body":[]}').test(sent)).toBe(true);
      else expect(sent).toBe(once.calls[0].prompt);
      const twice = setup((c, n) => (n <= 2 ? bad : good(c))); await deal(twice.repo); await finding(twice.repo, 'f_1', 'Lock-up differs', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
      expect(val(await twice.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).body).toEqual(['Still 1.25x. [1]']); expect(twice.calls.map((c) => c.model)).toEqual(['standard', 'standard', 'thorough']); expect(twice.calls[2].prompt).toBe(twice.calls[0].prompt);
    }
    const never = setup(() => 'no'); await deal(never.repo); await finding(never.repo, 'f_1', 'Lock-up differs', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
    const r = await never.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    expect(!r.ok && r.error).toEqual({ kind: 'failed', message: 'The AI’s reply could not be read' });
    expect(never.calls.map((c) => c.model)).toEqual(['standard', 'standard', 'thorough']);
    const down = setup(() => { const e: any = new Error('ECONNREFUSED'); e.code = 'unreachable'; throw e; }); await deal(down.repo); await finding(down.repo, 'f_1', 'Lock-up differs', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
    const d = await down.ai.reassess({ dealId: 'd1', findingId: 'f_1' }); expect(!d.ok && d.error.kind).toBe('unreachable'); expect(down.calls.length).toBe(1);        // a service that is down is not a reason to try a dearer model
  });

  it('the brief is written by the standard model, links only to findings that exist, and is not asked for again until a finding changes', async () => {
    const said = ['The {lock-up mismatch|f_1} matters most. [1]', 'Also {something else|f_1}.', 'A third paragraph.',
      'A fourth.', 'A fifth.', 'A sixth, with {a late one|f_200}.'];
    const s = setup(() => ({ paragraphs: said }));
    await deal(s.repo);
    expect(val(await s.ai.dealBrief('d1'))).toEqual({ paragraphs: [] }); expect(s.calls.length).toBe(0);                                              // no findings: nothing to say, nothing asked
    await finding(s.repo, 'f_1', 'Lock-up differs'); await finding(s.repo, 'f_2', 'Closed already', { status: 'closed' });
    // a deal's worth of open findings (#1222)
    for (let n = 3; n <= 200; n++) await finding(s.repo, `f_${n}`, `Open finding ${n}`);
    const b = val(await s.ai.dealBrief('d1'));
    // every paragraph the model wrote is kept (#1222), links to findings among the 200 open ones included
    expect(b.paragraphs).toEqual([
      'The {lock-up mismatch|f_1} matters most.', 'Also {something else|f_1}.', 'A third paragraph.',
      'A fourth.', 'A fifth.', 'A sixth, with {a late one|f_200}.',
    ]);
    expect(s.calls[0].model).toBe('standard'); expect(s.calls[0].files).toEqual([]); expect(s.calls[0].prompt).toContain('f_1 (Legal): Lock-up differs'); expect(s.calls[0].prompt).not.toContain('Closed already');
    val(await s.ai.dealBrief('d1')); expect(s.calls.length).toBe(1); expect(s.coreCalls.length).toBe(0);                                              // written from the findings as stored: no document is read
    val(await s.repo.transaction({ writes: [{ kind: 'finding', id: 'f_1', data: { id: 'f_1', dealId: 'd1', title: 'Lock-up differs', workstream: 'Legal', status: 'open', body: ['Rewritten.'], sources: [] }, expectedRev: 1 }] }));
    val(await s.ai.dealBrief('d1')); expect(s.calls.length).toBe(2);
    const thinBrief = setup((_c, n) => (n === 1 ? { paragraphs: [] } : { paragraphs: ['One.'] })); await deal(thinBrief.repo); await finding(thinBrief.repo, 'f_1', 'Lock-up differs');
    expect(val(await thinBrief.ai.dealBrief('d1')).paragraphs).toEqual(['One.']);
    expect(thinBrief.calls[1].prompt).toMatch(fenced('{"paragraphs":[]}'));
    expect(thinBrief.calls[1].prompt).toContain('That cannot be used: "paragraphs" has no paragraphs in it.');
    const twice = setup((_c, n) => (n === 1 ? 'no' : { paragraphs: ['One.'] })); await deal(twice.repo); await finding(twice.repo, 'f_1', 'Lock-up differs');
    expect(val(await twice.ai.dealBrief('d1')).paragraphs).toEqual(['One.']); expect(twice.calls.map((c) => c.model)).toEqual(['standard', 'standard']);
    const thrice = setup((_c, n) => (n <= 2 ? 'no' : { paragraphs: ['One.'] })); await deal(thrice.repo); await finding(thrice.repo, 'f_1', 'Lock-up differs');
    expect(val(await thrice.ai.dealBrief('d1')).paragraphs).toEqual(['One.']); expect(thrice.calls.map((c) => c.model)).toEqual(['standard', 'standard', 'thorough']);
  });

  it('the import layout comes from the fast model and keeps only headings that are in the row it names', async () => {
    const sheets = [{ name: 'Cover', first: 1, rows: [['Q&A log']] }, { name: 'Q&A', first: 5, rows: [['Lender queries'], ['Ref', 'Lender query', 'Sponsor reply', 'Raised by']] }];
    const s = setup(() => ({ sheet: 'Q&A', headerRow: 6, fields: { n: 'Ref', text: 'Lender query', response: 'Sponsor reply', askedBy: 'Not a heading', invented: 'Ref' } }));
    expect(val(await s.ai.layout!({ fileName: 'log.xlsx', bytes: new Uint8Array(), sheets, fields: ['n', 'text', 'response', 'askedBy'] }))).toEqual({ sheet: 'Q&A', headerRow: 6, fields: { n: 'Ref', text: 'Lender query', response: 'Sponsor reply' } });
    expect(s.calls.map((c) => c.model)).toEqual(['fast']);
    const rows = 'Sheet "Cover":[\\s\\S]+6: Ref \\| Lender query \\| Sponsor reply \\| Raised by';
    expect(s.calls[0].prompt).toMatch(fencedPattern(rows));
    const wrong = await setup(() => ({ sheet: 'Nowhere', headerRow: 1, fields: {} })).ai.layout!({ fileName: 'log.xlsx', bytes: new Uint8Array(), sheets, fields: ['text'] }); expect(!wrong.ok && wrong.error.message).toBe('No table found');
  });

  it('whether an answer addresses a question is judged by the standard model from the two texts alone, and its reason is kept as written', async () => {
    const s = setup(() => ({ verdict: ' Partly ', why: 'It gives the figure the base case uses,\n  not where it comes from.' }));
    const i = { dealId: 'd1', question: 'Which operating assumption does the base case use, and where does it come from?', answer: 'The base case uses 98% availability.' };
    expect(val(await s.ai.addresses!(i))).toEqual({ verdict: 'partly', why: 'It gives the figure the base case uses,\n  not where it comes from.' });
    expect(s.calls.map((c) => c.model)).toEqual(['standard']); expect(s.calls[0].files).toEqual([]);   // no documents go with it
    expect(s.calls[0].prompt).toContain(i.question); expect(s.calls[0].prompt).toMatch(fenced(i.answer));
    const long = setup(() => ({ verdict: 'no', why: 'x'.repeat(500) })); expect(val(await long.ai.addresses!(i)).why).toHaveLength(500);
    const odd = setup(() => ({ verdict: 'maybe', why: 'Hard to say.' }));
    const oddResult = await odd.ai.addresses!(i);
    expect(!oddResult.ok && oddResult.error.message).toBe('The AI’s reply could not be read');
    expect(odd.calls).toHaveLength(2);   // sent back once, then given up (#1058)
  });

  it(
    'asks for a reason in as few words as the control file says' +
    ' when it checks that an answer addresses a question',
    async () => {
    describing.whyWords = 9;
    const s = setup(() => ({ verdict: 'yes', why: 'It gives it.' }));
    val(await s.ai.addresses!({ dealId: 'd1', question: 'What is the lock-up ratio?', answer: 'It is 1.25x.' }));
    expect(s.calls[0].prompt).toContain('one short sentence, under 9 words');
    describing.whyWords = 20;
  });

  it('sends a Check verdict that is not yes, partly or no back once, saying what is wrong (#1058)', async () => {
    const good = { verdict: 'yes', why: 'It gives it.' };
    const s = setup((_c, n) => (n === 1 ? { verdict: 'maybe', why: 'Hard to say.' } : good));
    const i = { dealId: 'd1', question: 'What is the lock-up ratio?', answer: 'It is 1.25x.' };
    expect(val(await s.ai.addresses!(i))).toEqual({ verdict: 'yes', why: 'It gives it.' });
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1].prompt).toContain('That cannot be used: "verdict" is not "yes", "partly" or "no"');
  });

  it('keeps a Merge Both Versions reply as written, even with a bracketed note in it (#1058)', async () => {
    const i = { dealId: 'd1', question: 'When is COD?', app: 'COD is in March.', log: 'COD is March 3.' };
    const noted = setup(() => ({ text: 'COD is [confirm date] March 3.' }));
    expect(val(await noted.ai.merge!(i))).toEqual({ text: 'COD is [confirm date] March 3.' });
    expect(noted.calls).toHaveLength(1);
  });

  it('sends an empty Merge Both Versions reply back once, saying what is wrong (#1058)', async () => {
    const i = { dealId: 'd1', question: 'When is COD?', app: 'COD is in March.', log: 'COD is March 3.' };
    {
      const s = setup((_c, n) => (n === 1 ? { text: '' } : { text: 'COD is March 3.' }));
      expect(val(await s.ai.merge!(i))).toEqual({ text: 'COD is March 3.' });
      expect(s.calls).toHaveLength(2);
      expect(s.calls[1].prompt).toContain('That cannot be used:');
    }
    const never = setup(() => ({ text: '' }));
    const r = await never.ai.merge!(i);
    expect(!r.ok && r.error.message).toBe('The AI’s reply could not be used');
    expect(never.calls).toHaveLength(2);
  });

  it('reports an unreachable service on the send-back as unreachable, for Check and Merge (#1058)', async () => {
    const down = () => { throw Object.assign(new Error('down'), { code: 'unreachable' }); };
    const merging = setup((_c, n) => (n === 1 ? { text: '' } : down()));
    const merged = await merging.ai.merge!({ dealId: 'd1', question: 'When is COD?', app: 'March.', log: 'March 3.' });
    expect(!merged.ok && merged.error.kind).toBe('unreachable');
    const checking = setup((_c, n) => (n === 1 ? { verdict: 'maybe', why: '' } : down()));
    const checked = await checking.ai.addresses!({ dealId: 'd1', question: 'What is the ratio?', answer: '1.25x.' });
    expect(!checked.ok && checked.error.kind).toBe('unreachable');
  });
});

// ── the first pass ──────────────────────────────────────────────────────────────────────────────────────────────────────
/** A stand-in for the firm's checklist: three layers, as the real one has. The items are made up for these tests. */
const LIST: Checklist = {
  broad: [{ id: 'b1', text: 'The lock-up ratio is the same in the credit agreement and the term sheet' }, { id: 'b2', text: 'The capacity in the information memorandum matches the financial model' }, { id: 'b3', text: 'An insurance advisor report covers the construction period' }, { id: 'b4', text: 'The sponsor is named consistently' }],
  product: [{ id: 'p1', text: 'Derivatives have been signed off by the directors' }, { id: 'p2', text: ' the lock-up ratio is the same in the  credit agreement and the term sheet ' }, { id: 'b2', text: 'Same id as an earlier item' }, { id: '', text: 'No id' }, { id: 'p3', text: ' ' }],
  sector: [{ id: 's1', text: 'The interconnection permit is in place' }, { id: 's2', text: 'The debt sizing in the model follows the term sheet' }, { id: 's3', text: 'Decommissioning is provided for' }],
};
/** A satisfied result that says where, as a real reply must: the first document in the call that has pages, at page 1 (a cell of the first, with only spreadsheets). The fast model's quick look is not asked for a place and gives none. */
const OK = (c: Call): { result: string; where?: object[] } => {
  if (!c.prompt.includes('Add "where"')) return { result: 'ok' };
  const docs = [
    ...c.prompt.split('\n\nCheck each of these')[0].matchAll(new RegExp(`^(${LISTED_ID}): ([^\\n]*)$`, 'gm')),
  ];
  const paged = docs.find((m) => !/\.(xlsx|xlsm|xlsb|xls|ods|csv)\b/i.test(m[2]));
  return paged ? { result: 'ok', where: [{ doc: paged[1], page: 1, quote: 'As the item requires.' }] } : docs[0] ? { result: 'ok', where: [{ doc: docs[0][1], sheet: 'Sheet1', cell: 'A1' }] } : { result: 'ok' };
};
const idOf = (text: string) => [...LIST.broad, ...LIST.product, ...LIST.sector].find((it) => it.text === text)?.id ?? '?';
/** answer a first-pass call item by item */
const itemReply = (c: Call, each: (id: string, c: Call) => object | undefined) => ({ items: itemsIn(c).map((it) => { const r = each(idOf(it.text), c); return r ? { id: it.tag, ...r } : null; }).filter(Boolean) });
/** the stand-in fast agent flags these items (by id) as findings, or gaps, so the standard model settles them */
const flagIds = (ids: string[], kind: 'finding' | 'gap' = 'finding'): Flags =>
  (it) => (ids.includes(it.id) ? kind : undefined);
/** the items `usual` does not answer with a plain ok: the fast agent flags them, the standard model decides */
const USUAL_FLAGS = flagIds(['b1', 'b3', 'b4', 'p1', 's1', 's2', 's3']);
const has = (c: Call, d: DocRecord) => tag(c, d) !== 'doc_?';
const LOCKUP = (c: Call) => ({ result: 'finding', title: 'Lock-up ratio differs between the credit agreement and the term sheet', workstream: 'Legal', body: ['The draft sets it at 1.25x. [1]', 'The term sheet has 1.30x. [2]'], next: 'Confirm with counsel which was agreed.', sources: [{ doc: tag(c, FA), page: 14 }, { doc: tag(c, TS), page: 3 }] });
const SIZING = (c: Call) => ({ result: 'finding', title: 'Debt sizing in the model departs from the term sheet', workstream: 'Financial', body: ['The model sizes to 1.20x. [1] The term sheet says 1.30x. [2]'], next: '', sources: [{ doc: tag(c, MODEL), cell: 'Debt!B2' }, { doc: tag(c, TS), page: 4 }] });
/** how the stand-in model reads the standard deal: one clear finding, one that is thin the first time, two gaps, one item that needs a minor document */
/** the asks to fix a reply of a given kind (the stand-in's unreadable picks are sent back to be fixed too) */
const fixesOf = (s: { fixCalls: Call[] }, field: string) => s.fixCalls.filter((c) => c.prompt.split('\n')[0].includes(`"${field}"`) || c.prompt.split('\n')[0].includes(`fields: ${field}`));
const usualFor = (id: string, c: Call): object | undefined => (
  id === 'b1' ? LOCKUP(c) : id === 'b2' ? OK(c)
  : id === 'b3' ? { result: 'more', need: 'insurance advisor report' }
  : id === 'b4' ? { result: 'finding', title: 'Deleted by a person before', workstream: 'Legal', body: ['A. [1] B. [2]'], sources: [{ doc: tag(c, IM), page: 2 }, { doc: tag(c, FA), page: 2 }] }
  : id === 'p1' ? (has(c, MINUTES) ? OK(c) : { result: 'more', need: 'board minutes on hedging' })
  : id === 's1' ? { result: 'more', need: 'interconnection permit' }
  : id === 's2' ? (c.model === 'thorough' ? SIZING(c) : { result: 'finding', title: 'Debt sizing',
    body: ['Cited nowhere that opens. [1] [2]'],
    sources: [{ doc: tag(c, MODEL), cell: 'B2' }, { doc: tag(c, MODEL), page: 1 }] })
  : id === 's3' ? (c.model === 'thorough' ? { result: 'maybe' } : undefined) : undefined);
const usual = (c: Call) => itemReply(c, (id) => usualFor(id, c));
/** a finding a person deleted; `item` is the checklist item it was raised on, which is what a later check matches it by */
const tomb = (repo: Repository, id: string, title: string, item?: string) => repo.transaction({ writes: [{ kind: 'tombstone', id, data: { kind: 'finding', dealId: 'd1', id, title, snapshot: item ? { itemId: item } : {} }, expectedRev: null }], index: { dealId: 'd1', add: [{ kind: 'tombstone', id }] } });
const storedFindings = async (repo: Repository) => val(await repo.list('finding', 'd1')).map((l) => Finding.parse({ ...(l.envelope.data as object), rev: l.rev, dealId: 'd_01HZZZZZZZZZZZZZZZZ0000000' }));   // the tests' deal id is short; everything else must be exactly what the app reads

/** the same documents as indexing leaves them: no summary, only the words each uses most */
const bare = (d: DocRecord, ...words: string[]): DocRecord => { const { summary: _s, keywords: _k, ...rest } = d; return { ...rest, words }; };
const BARE = () => ({ d1: [bare(FA, 'lender', 'borrower', 'lock-up'), bare(TS, 'margin', 'tenor'), bare(IM, 'project', 'sponsor'), bare(MODEL, 'dscr', 'debt'), bare(SIDE, 'step-in', 'lender'), bare(MINUTES, 'hedging', 'board')] });

const memoWrite = (call: Call) => call.prompt.includes('Write up this risk on the deal');
const memoDeal = { ...scaleMemoInput.deal, name: 'Sample transaction', counterparty: '' };
const lockUp = {
  ...scaleMemoInput.findings.find(({ title }) => title.startsWith('Lock-up ratio'))!,
  body: ['The draft uses a 1.25x ratio. [1]'], sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }],
};
const testPeriod = {
  ...scaleMemoInput.findings.find(({ title }) => title.startsWith('Distribution test'))!,
  body: ['The draft uses a six-month period. [1]'], sources: [{ doc: TS.name, loc: 'p. 3', docId: TS.docId }],
};
const memoEvidence = new Map([lockUp, testPeriod].map((record) => [record.id, record]));
const memoFindings = scaleMemoInput.findings.map((record) => memoEvidence.get(record.id) ?? record);
const openMemoFindings = memoFindings.filter(({ status }) => status === 'open');
const closedFinding = memoFindings.find(({ status }) => status === 'closed')!;
const unratedFinding = openMemoFindings.at(-1)!;
const distributionRisk = {
  title: 'Distribution terms differ from the term sheet', findings: [lockUp.id, testPeriod.id],
};

async function setupMemoReplies(groups: unknown[], write: (call: Call, attempt: number) => unknown = () => ({})) {
  let writes = 0;
  const byId = new Map(openMemoFindings.slice(0, -1).map(({ id }) => [id, 'Low']));
  byId.set(lockUp.id, 'High');
  byId.delete(testPeriod.id);
  const standIn = setup((call) => {
    if (call.prompt.startsWith('Rate each of these open findings')) {
      const ids = [...call.prompt.matchAll(/^(f_\w+) \(/gm)].map((match) => match[1]);
      const ratings = ids.filter((id) => byId.has(id)).map((id) => ({ id, rating: byId.get(id) }));
      // The model omits this rating on the first pass and supplies it when asked again.
      if (ids.includes(testPeriod.id)) byId.set(testPeriod.id, 'Medium');
      return { ratings };
    }
    if (call.prompt.startsWith('These are the open findings on a deal, each with')) return { risks: groups };
    if (memoWrite(call)) return write(call, ++writes);
    return { paragraphs: ['The deal finances a solar project.'], sources: [] };
  }, { d1: [FA, TS] });
  await deal(standIn.repo, 'd1', memoDeal.name);
  for (const { id, title, workstream, status, body, sources } of memoFindings) {
    await finding(standIn.repo, id, title, { workstream, status, body, sources });
  }
  return standIn;
}

describe('deal memo model replies', () => {
  it('keeps valid risk groups beside malformed entries and leaves every open finding in exactly one risk', async () => {
    const offtake = openMemoFindings.find(({ title }) => title.startsWith('Offtake contract'))!;
    const merchant = openMemoFindings.find(({ title }) => title.startsWith('Merchant prices'))!;
    const offtakeRisk = { title: 'The base case overstates contracted output', findings: [offtake.id, merchant.id] };
    const standIn = await setupMemoReplies([
      { ...distributionRisk, findings: [...distributionRisk.findings, lockUp.id] },
      null, 4, 'a risk', ['an array'], false, {},
      { ...offtakeRisk, findings: [lockUp.id, ...offtakeRisk.findings] },
    ]);
    const memo = val(await standIn.ai.memo!('d1'));
    expect(memo.ratings[lockUp.id]).toBe('High');
    expect(memo.ratings[testPeriod.id]).toBe('Medium');
    expect(memo.ratings[offtake.id]).toBe('Low');
    expect(memo.ratings[unratedFinding.id]).toBeUndefined();
    expect(memo.risks!.slice(0, 2)).toEqual([distributionRisk, offtakeRisk]);
    expect(memo.risks!.flatMap((risk) => risk.findings).sort()).toEqual(openMemoFindings.map(({ id }) => id).sort());
    expect(memo.risks!.slice(2)).toHaveLength(openMemoFindings.length - 4);
    expect(memo.risks!.slice(2).every(({ findings }) => findings.length === 1)).toBe(true);
  });

  it('uses one risk per open finding when none of the supplied groups is usable', async () => {
    const standIn = await setupMemoReplies([null, 4, ['an array'], { findings: [closedFinding.id, 'f_unknown'] }]);
    const memo = val(await standIn.ai.memo!('d1'));
    expect(memo.risks).toEqual(openMemoFindings.map(({ id, title }) => ({ title, findings: [id] })));
  });

  const creditWords = 'The credit agreement sets the distribution lock-up ratio at 1.25x for six months.';
  const termWords = 'The signed term sheet sets the distribution lock-up ratio at 1.30x for twelve months.';
  const overlong = [
    { name: 'three paragraphs', paragraphs: [`${creditWords} [1]`, `${termWords} [2]`, 'The ratios differ. [1]'] },
    {
      name: '201 words in two paragraphs',
      paragraphs: [`${'covenant '.repeat(99)}threshold. [1]`, `${'distribution '.repeat(100)}test. [2]`],
    },
    {
      name: 'oversized text joined when export drops control characters',
      paragraphs: [`${Array(15).fill('x'.repeat(199)).join('\u000b')} The draft sets the ratio. [1]`],
    },
    {
      name: '201 words after removing a finding ID',
      paragraphs: [`${'covenant '.repeat(199)}${lockUp.id}. [1]`],
    },
    {
      name: 'three paragraphs in a single string',
      paragraphs: [`${creditWords} [1]\r\n\r\n${termWords} [2]\n \nThe ratios differ. [1]`],
    },
    {
      name: 'three paragraphs separated by NULs',
      paragraphs: [`${creditWords} [1]\0${termWords} [2]\0The ratios differ.`],
    },
  ];
  const citedRiskReply = (call: Call, paragraphs: string[]) => ({
    paragraphs, sources: [{ doc: tag(call, FA), page: 14 }, { doc: tag(call, TS), page: 3 }],
  });

  it.each(overlong)('retries and escalates a deal memo key risk write-up with $name', async ({ paragraphs }) => {
    const valid = [`${creditWords} [1]`, `${termWords} [2]`];
    const standIn = await setupMemoReplies([distributionRisk], (call, attempt) => {
      if (call.prompt.length > 100_000) throw Object.assign(new Error('Request too long'), { code: 'toolong' });
      return citedRiskReply(call, attempt <= 2 ? paragraphs : ['', valid[0], '  ', valid[1]]);
    });
    const memo = val(await standIn.ai.memo!('d1'));
    const writes = standIn.calls.filter(memoWrite);
    expect(writes.map(({ model }) => model)).toEqual(['standard', 'standard', 'thorough']);
    expect(writes[1].prompt).toContain('200 words');
    expect(writes[1].prompt).toContain('That cannot be used:');
    expect(memo.risks![0]).toEqual({
      ...distributionRisk, body: valid, sources: [...lockUp.sources, ...testPeriod.sources],
    });
  });

  it.each([60, 120])(
    'asks for a key risk write-up of at most %i words and sends back a longer one' +
    ', as memo.riskWords says',
    async (most) => {
    describing.riskWords = most;
    const within = [
      `${'covenant '.repeat(most / 2 - 1)}threshold. [1]`,
      `${'distribution '.repeat(most / 2 - 1)}test. [2]`,
    ];
    const over = [`${'covenant '.repeat(most / 2)}threshold. [1]`, `${'distribution '.repeat(most / 2)}test. [2]`];
    const standIn = await setupMemoReplies([distributionRisk], (call, attempt) => ({
      paragraphs: attempt === 1 ? over : within,
      sources: [{ doc: tag(call, FA), page: 14 }, { doc: tag(call, TS), page: 3 }],
    }));
    const memo = val(await standIn.ai.memo!('d1'));
    const writes = standIn.calls.filter(memoWrite);
    expect(writes[0].prompt).toContain(`at most ${most} words in all`);
    expect(writes).toHaveLength(2);
    expect(writes[1].prompt).toContain(`${most} words`);
    expect(memo.risks![0].body).toEqual(within);
    describing.riskWords = 200;
  });

  it('asks for the summary, risk titles and reasons in the number of words the control file says', async () => {
    Object.assign(describing, { summaryWords: 90, riskTitleWords: 7 });
    const standIn = await setupMemoReplies([distributionRisk]);
    val(await standIn.ai.memo!('d1'));
    expect(
      standIn.calls.some(
        (c) =>
          c.prompt.includes('Write the summary of a deal memo') &&
          c.prompt.includes('at most 90 words in all'),
      ),
    ).toBe(true);
    expect(standIn.calls.some((c) => c.prompt.includes('(at most 7 words)'))).toBe(true);
    Object.assign(describing, { summaryWords: 170, riskTitleWords: 12 });
  });

  it('accepts a deal memo key risk write-up of exactly 200 words with two cited paragraphs', async () => {
    const body = [`${'covenant '.repeat(99)}threshold. [1]`, `${'distribution '.repeat(99)}test. [2]`];
    const standIn = await setupMemoReplies([distributionRisk], (call) => citedRiskReply(call, body));
    const memo = val(await standIn.ai.memo!('d1'));
    expect(standIn.calls.filter(memoWrite).map(({ model }) => model)).toEqual(['standard']);
    expect(memo.risks![0]).toEqual({
      ...distributionRisk, body, sources: [...lockUp.sources, ...testPeriod.sources],
    });
  });

  it('retries an overlong deal memo write-up when Standard and Thorough share a model', async () => {
    const valid = [`${creditWords} [1]`, `${termWords} [2]`];
    const standIn = await setupMemoReplies([distributionRisk], (call, attempt) =>
      citedRiskReply(call, attempt < 3 ? overlong[0].paragraphs : valid));
    standIn.svc.offered.thorough = standIn.svc.offered.standard;
    const memo = val(await standIn.ai.memo!('d1'));
    const writes = standIn.calls.filter(memoWrite);
    expect(writes.map((call) => call.model)).toEqual(['standard', 'standard', 'standard']);
    expect(writes[1].prompt).toContain('That cannot be used:');
    expect(memo.risks![0]).toEqual({
      ...distributionRisk, body: valid, sources: [...lockUp.sources, ...testPeriod.sources],
    });
  });

  it('escalates the original deal memo request if the correction is too long for Standard', async () => {
    const valid = [`${creditWords} [1]`, `${termWords} [2]`];
    const standIn = await setupMemoReplies([distributionRisk], (call) => {
      if (call.prompt.includes('That cannot be used:')) {
        throw Object.assign(new Error('Request too long'), { code: 'toolong' });
      }
      return citedRiskReply(call, call.model === 'thorough' ? valid : overlong[0].paragraphs);
    });
    const memo = val(await standIn.ai.memo!('d1'));
    const writes = standIn.calls.filter(memoWrite);
    expect(writes.map((call) => call.model)).toEqual(['standard', 'standard', 'thorough']);
    expect(writes[2].prompt).toBe(writes[0].prompt);
    expect(writes[2].files).toEqual(writes[0].files);
    expect(memo.risks![0]).toEqual({
      ...distributionRisk, body: valid, sources: [...lockUp.sources, ...testPeriod.sources],
    });
  });

  it('keeps all six paragraphs of a key risk write-up that stays over the limit (#1222)', async () => {
    const six = Array.from({ length: 6 }, (_, n) => `${termWords} [${(n % 2) + 1}]`);
    const standIn = await setupMemoReplies([distributionRisk], (call) => citedRiskReply(call, six));
    const memo = val(await standIn.ai.memo!('d1'));
    expect(memo.risks![0].body).toEqual(six);
  });

  it('keeps the last deal memo key risk write-up as given when every reply is over the limit (#806)', async () => {
    const longest = overlong[0].paragraphs;   // three paragraphs: none is cut when it is kept
    const standIn = await setupMemoReplies([distributionRisk], (call, attempt) =>
      citedRiskReply(call, attempt < 3 ? overlong[1].paragraphs : longest));
    const memo = val(await standIn.ai.memo!('d1'));
    expect(standIn.calls.filter(memoWrite).map(({ model }) => model)).toEqual(['standard', 'standard', 'thorough']);
    expect(memo.risks![0].body).toEqual(longest);
  });

  it.skipIf(!hasOffice)('never keeps a write-up with characters the memo file cannot hold, so the export works (#806)',
    async () => {
      const unwritable = [`${creditWords} \uffff [1]`, `${termWords} \u0001 [2]`];
      const standIn = await setupMemoReplies([distributionRisk], (call) => citedRiskReply(call, unwritable));
      const memo = val(await standIn.ai.memo!('d1'));
      expect(standIn.calls.filter(memoWrite).map(({ model }) => model)).toEqual(['standard', 'standard', 'thorough']);
      expect(memo.risks![0]).toEqual(distributionRisk);
      const content = memoContent({
        ...scaleMemoInput, deal: memoDeal, findings: memoFindings,
        groups: memo.risks, ratings: memo.ratings, summary: memo.summary,
      });
      const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-memo-ai-lo-'));
      const exported = await libreOfficeSheets(libreOfficeConverter({ soffice, profile })).document!(
        memoDocument(content, 'AI'));
      expect(exported.ok).toBe(true);
    }, 120_000);

  it('sends a long deal memo key risk write-up back to shorten and uses the shorter reply (#806)', async () => {
    const short = [`${creditWords} [1]`];
    const standIn = await setupMemoReplies([distributionRisk], (call, attempt) =>
      citedRiskReply(call, attempt === 1 ? overlong[1].paragraphs : short));
    const memo = val(await standIn.ai.memo!('d1'));
    const writes = standIn.calls.filter(memoWrite);
    expect(writes.map(({ model }) => model)).toEqual(['standard', 'standard']);
    expect(writes[1].prompt).toContain('shorten it to fit');
    expect(memo.risks![0].body).toEqual(short);
  });

  it('keeps a key risk write-up of one very long unbroken word without sending it back (#806)', async () => {
    const token = [`${'x'.repeat(6_000)} [1]`];
    const standIn = await setupMemoReplies([distributionRisk], (call) => citedRiskReply(call, token));
    const memo = val(await standIn.ai.memo!('d1'));
    expect(standIn.calls.filter(memoWrite)).toHaveLength(1);
    expect(memo.risks![0].body).toEqual(token);
  });

  it.each([
    ['empty', []],
  ])('falls back to the findings\' own words when the write-up is %s (#806)', async (_name, paragraphs) => {
    const standIn = await setupMemoReplies([distributionRisk], (call) => citedRiskReply(call, paragraphs));
    const memo = val(await standIn.ai.memo!('d1'));
    expect(standIn.calls.filter(memoWrite).map(({ model }) => model)).toEqual(['standard', 'standard', 'thorough']);
    expect(memo.risks![0]).toEqual(distributionRisk);
  });

  it('keeps the edge spaces and tabs of the paragraphs a key risk write-up comes back with', async () => {
    const edged = [` ${creditWords} [1]`, `\t${termWords} [2]`];
    const standIn = await setupMemoReplies([distributionRisk], (call) => citedRiskReply(call, edged));
    const memo = val(await standIn.ai.memo!('d1'));
    expect(memo.risks![0].body).toEqual(edged);
  });
});

describe('what a document is', () => {
  it('counts current reporting periods rather than files toward a core series (#432)', async () => {
    const name = 'Monthly Operating Report.pdf';
    const reports = ['2025-01-10', '2025-01-25', '2025-02-18', '2025-03-15'].map((date, index) =>
      doc(100 + index, name, { rel: `Operations/${date}/${name}` }));
    const core = async (docs: DocRecord[]) => {
      const s = setup(() => ({}), { d1: docs }, { library: [['monthly operating report']] });
      return val(await s.ai.progress('d1')).folders;
    };
    expect(await core(reports.slice(0, 3))).toMatchObject([{ files: 3, core: 2 }]);
    expect(await core(reports)).toMatchObject([{ files: 4, core: 1 }]);
  });

  it('keeps the existing core places for a minutes series with a January draft (#432)', async () => {
    const filings = [
      ['2025-01-04', 'January'], ['2025-01-09', 'January'], ['2025-02-04', 'February'], ['2025-03-04', 'March'],
    ];
    const docs = filings.map(([date, month], i) => {
      const name = `Board Minutes ${month} 2025.pdf`;
      return doc(100 + i, name, { rel: `Operations/${date}/${name}` });
    });
    const s = setup(() => ({}), { d1: docs }, { library: [['board minutes']] });
    expect(val(await s.ai.progress('d1')).folders).toMatchObject([{ files: 4, core: 3 }]);
  });

  it.each([
    ['Monthly Compliance Report Required by Credit Agreement', 'Operations', ['']],
    ['Monthly Operating Report', 'Operations', ['Plant 1 ', 'Plant 2 ']],
    ['Monthly Operating Report', 'Operations', ['Plant No. 1 ', 'Plant No. 2 ']],
  ])('gives each asset one core place for its three periods of %s (#432)', async (title, parent, assets) => {
    const name = `${title}.pdf`;
    const paths = assets.flatMap((asset) => ['2025-01', '2025-02', '2025-03']
      .map((date) => `${parent}/${asset}${date}/${name}`));
    const docs = paths.map((rel, index) => doc(100 + index, name, { rel }));
    const s = setup(() => ({}), { d1: docs }, { library: [[title.toLowerCase()]] });
    expect(val(await s.ai.progress('d1')).folders).toMatchObject([{ files: docs.length, core: assets.length }]);
  });

  it('keeps independent core places when only the folder supplies a record kind (#432)', async () => {
    const name = 'Plant Performance.pdf';
    const docs = ['2025-01', '2025-02', '2025-03'].map((date, index) =>
      doc(100 + index, name, { rel: `Operations/Monthly Reports/${date}/${name}` }));
    const s = setup(() => ({}), { d1: docs }, { library: [['plant performance']] });
    expect(val(await s.ai.progress('d1')).folders).toMatchObject([{ files: 3, core: 3 }]);
  });

  it.each([
    ['2025-01 January', '2025-02 February', '2025-03 March'],
    ['North Plant 2025-01 January', '2025-02 February North Plant', 'North Plant 2025-03 March'],
    ['North Plant 2025-01 (January)', 'North Plant 2025-02 (February)', 'North Plant 2025-03 (March)'],
  ] as const)('uses one series for %s, %s, and %s (#432)', async (...folders) => {
    const name = 'Monthly Operating Report.pdf';
    const docs = folders
      .map((folder, i) => doc(100 + i, name, { rel: `Operations/${folder}/${name}` }));
    const s = setup(() => ({}), { d1: docs }, { library: [['monthly operating report']] });
    expect(val(await s.ai.progress('d1')).folders).toMatchObject([{ files: 3, core: 1 }]);
  });

  it.each([
    ['Monthly Compliance Report Required by Credit Agreement', ['January 2025', 'February 2025', 'March 2025']],
    ['Quarterly Operating Report', ['First Quarter 2025', 'Second Quarter 2025', 'Third Quarter 2025']],
    ['Quarterly Operating Report Wind Farm Alpha', ['Q1 2025', 'Q2 2025', 'Q3 2025']],
  ])('uses the period in three dated file names for %s (#432)', async (title, periods) => {
    const docs = periods.map((period, i) => {
      const name = `${title} - ${period}.pdf`;
      return doc(100 + i, name, { rel: `Operations/2025-0${i + 1}/${name}` });
    });
    const s = setup(() => ({}), { d1: docs }, { library: [[title.toLowerCase()]] });
    expect(val(await s.ai.progress('d1')).folders).toMatchObject([{ files: 3, core: 1 }]);
  });

  it('nothing is described at indexing: the core documents are described once they are chosen, by the fast model from the document itself, and no other until it is read', async () => {
    const query = (c: Call) => c.prompt.includes('And the margin?') ? 'margin' : 'lock-up ratio';
    const s = searching(() => ({ text: 'ok', sources: [] }), query, BARE(), { describes: true });
    val(await s.ai.answer(ask('What is the lock-up ratio?'))); await s.ai.described('d1');
    // core was worked out from paths and most-used words alone, with no model
    expect(s.coreCalls.length).toBe(0);
    expect(s.describeCalls.map((c) => [c.model, sentNames(c)]).sort()).toEqual([['fast', ['Credit Agreement.pdf']], ['fast', ['Information memorandum.pdf']], ['fast', ['Model v12.xlsx']], ['fast', ['Term sheet (signed).pdf']]]);
    const by = (n: string) => s.recs.d1.find((r) => r.name === n)!;
    expect(by('Credit Agreement.pdf')).toMatchObject({ summary: 'This is Credit Agreement.pdf.', keywords: ['described'], words: ['lender', 'borrower', 'lock-up'] }); expect(by('Side letter.pdf').summary).toBeUndefined(); expect(by('Board minutes March.pdf').summary).toBeUndefined();
    expect(s.svc.uploads).toBe(4);                                                                                                         // the side letter and the minutes were never sent anywhere
    // asked again, nothing is described twice; and the listing now shows the description
    val(await s.ai.answer(ask('And the margin?'))); await s.ai.described('d1'); expect(s.describeCalls.length).toBe(4);   // describing a document does not change which are core
    // a document outside the core is described the first time a call reads it
    const t = searching(() => ({ text: 'ok', sources: [] }), 'step-in rights', BARE(), { describes: true });
    val(await t.ai.answer(ask('Who has step-in rights?'))); await t.ai.described('d1');
    expect(t.describeCalls.map((c) => sentNames(c)[0]).sort()).toEqual(['Credit Agreement.pdf', 'Information memorandum.pdf', 'Model v12.xlsx', 'Side letter.pdf', 'Term sheet (signed).pdf']); expect(t.recs.d1.find((r) => r.name === 'Side letter.pdf')!.summary).toBe('This is Side letter.pdf.');
    // without somewhere to keep a description, none is asked for
    const off = searching(() => ({ text: 'ok', sources: [] }), 'lock-up ratio', BARE());
    val(await off.ai.answer(ask('What is the lock-up ratio?')));
    await off.ai.described('d1');
    expect(off.describeCalls).toEqual([]);
  });

  it('a search by words finds a document by the words it uses most, described or not', async () => {
    const query = (c: Call) => c.prompt.includes('Who is the sponsor?') ? 'sponsor' : 'board hedging';
    // Match against the ranking alone, without core documents.
    const s = searching(() => ({ text: 'ok', sources: [] }), query, BARE(), { library: [] });
    val(await s.ai.answer(ask('What does the board say about hedging?'))); expect(sentNames(s.calls[0])).toEqual(['Board minutes March.pdf']);
    val(await s.ai.answer(ask('Who is the sponsor?'))); expect(sentNames(s.calls[1])).toEqual(['Information memorandum.pdf']);
  });

  it('a description is read loosely and capped; when the service cannot be reached, nothing is kept and the next read asks again', async () => {
    const bareTwo = { d1: [bare(FA, 'lender'), bare(SIDE, 'step-in')] };
    const s = searching(() => ({ text: 'ok', sources: [] }), 'lender step-in', bareTwo, { describes: true,
      describe: () => ({ summary: ' A senior credit agreement. ', keywords: ['lock-up', ' covenant ', 7, '', ...Array.from({ length: 40 }, (_, i) => `k${i}`)], type: 'Credit agreement' }) });
    val(await s.ai.answer(ask('Lender step-in?'))); await s.ai.described('d1');
    const fa = s.recs.d1.find((r) => r.name === FA.name)!;
    expect(fa.summary).toBe(' A senior credit agreement. ');
    expect(fa.keywords!.slice(0, 3)).toEqual(['lock-up', 'covenant', 'k0']);
    expect(fa.keywords!.length).toBe(30);
    expect(s.describeCalls[0].prompt).toContain('Include the other words people use for the same things');
    // the service down while describing: nothing is kept, no try is counted against the document, the answer is not held up, and the next read asks again
    let down = true;
    const describe = () => {
      if (down) throw Object.assign(new Error('offline'), { code: 'unreachable' });
      return { summary: 'Back.', keywords: [] };
    };
    const u = searching(() => ({ text: 'ok', sources: [] }), 'lender', { d1: [bare(FA, 'lender')] }, {
      describes: true, describe,
    });
    val(await u.ai.answer(ask('Lender?')));
    await u.ai.described('d1');
    expect(u.recs.d1[0].summary).toBeUndefined();
    expect(u.recs.d1[0].undescribed).toBeUndefined();
    // asked when it was chosen as core, and again when the answer read it unless that ask was still under way
    const asked = u.describeCalls.length;
    expect(asked).toBeGreaterThan(0);
    down = false;
    val(await u.ai.answer(ask('Lender?')));
    await u.ai.described('d1');
    expect(u.recs.d1[0].summary).toBe('Back.');
    expect(u.describeCalls.length).toBe(asked + 1);
  });

  it.each([1, 3, 8])('describes %i documents at the same time, as limits.describeAtOnce says', async (atOnce) => {
    describing.atOnce = atOnce;
    const many = Array.from({ length: 24 }, (_, i) => bare(doc(200 + i, `Agreement ${i}.pdf`), 'lender'));
    const recs = { d1: many };
    const opts = { describes: true as const };
    const s = searching(() => ({ text: 'ok', sources: [] }), 'lender', recs, opts);
    const inner = s.svc.script; let inFlight = 0; let most = 0;
    s.svc.script = async (input) => {
      if (!/^Describe the document/.test(input.prompt)) return inner(input);
      inFlight++; most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return inner(input);
    };
    val(await s.ai.answer(ask('Lender?'))); await s.ai.described('d1');
    expect(s.describeCalls.length).toBeGreaterThanOrEqual(8);
    expect(most).toBe(atOnce);
    describing.atOnce = 4;
  });

  it('asks for as many search terms of a document as the control file says, and keeps no more', async () => {
    describing.keywords = 4;
    const terms = Array.from({ length: 12 }, (_, i) => `term${i}`);
    const recs = { d1: [bare(FA, 'lender'), bare(SIDE, 'step-in')] };
    const opts = {
      describes: true as const,
      describe: () => ({ summary: 'A credit agreement.', keywords: terms }),
    };
    const s = searching(() => ({ text: 'ok', sources: [] }), 'lender step-in', recs, opts);
    val(await s.ai.answer(ask('Lender step-in?'))); await s.ai.described('d1');
    expect(s.describeCalls.length).toBeGreaterThan(0);
    for (const call of s.describeCalls) expect(call.prompt).toContain('up to 4 terms');
    for (const rec of recs.d1) expect(rec.keywords).toEqual(terms.slice(0, 4));
    describing.keywords = 30;
  });

  it(
    'a document the model cannot describe is tried as often, after as long a rest' +
    ', as the control file says',
    async () => {
    describing.tries = 2; describing.rest = 10_000;
    let now = Date.UTC(2026, 10, 10, 9); const tick = () => new Date(now++).toISOString();
    const recs = { d1: [bare(FA, 'lender'), bare(SIDE, 'step-in')] };
    const opts = {
      describes: true as const,
      clock: tick,
      describe: (c: Call) => (/Side letter/.test(c.prompt) ? 'no' : { summary: 'A credit agreement.', keywords: [] }),
    };
    const s = searching(() => ({ text: 'ok', sources: [] }), 'lender step-in', recs, opts);
    const sideAsks = () => s.describeCalls.filter((c) => /Side letter/.test(c.prompt)).length;
    const read = async () => { val(await s.ai.answer(ask('Lender step-in?'))); await s.ai.described('d1'); };
    await read(); expect(sideAsks()).toBe(1);
    now += 9_000; await read(); expect(sideAsks()).toBe(1);
    now += 2_000; await read(); expect(sideAsks()).toBe(2);
    now += 24 * 60 * 60_000; await read(); expect(sideAsks()).toBe(2);
    describing.tries = 3; describing.rest = 60_000;
  });
  it('a document the model cannot describe is tried three times, each after a longer rest, and then left alone for good, on every PC', async () => {
    let now = Date.UTC(2026, 10, 10, 9); const tick = () => new Date(now++).toISOString(); const MIN = 60_000;
    const recs = { d1: [bare(FA, 'lender'), bare(SIDE, 'step-in')] };
    const opts = {
      describes: true as const,
      clock: tick,
      describe: (c: Call) => (/Side letter/.test(c.prompt) ? 'no' : { summary: 'A credit agreement.', keywords: [] }),
    };
    const s = searching(() => ({ text: 'ok', sources: [] }), 'lender step-in', recs, opts);
    const side = () => recs.d1.find((r) => r.name === SIDE.name)!;
    const sideAsks = (x: { describeCalls: Call[] }) =>
      x.describeCalls.filter((c) => /Side letter/.test(c.prompt)).length;
    const read = async (x: typeof s) => { val(await x.ai.answer(ask('Lender step-in?'))); await x.ai.described('d1'); };
    await read(s); expect(sideAsks(s)).toBe(1); expect(s.fixCalls.length).toBe(1); expect(side()).toMatchObject({ undescribed: { tries: 1 } }); expect(side().summary).toBeUndefined();   // "no" was sent back once to be put right, and was not
    await read(s); now += 59_000; await read(s); expect(sideAsks(s)).toBe(1);                                                    // read again within the minute: not asked
    now += 2_000; await read(s); expect(sideAsks(s)).toBe(2); expect(side().undescribed!.tries).toBe(2);                         // a minute on: the second try
    now += 4 * MIN; await read(s); expect(sideAsks(s)).toBe(2);                                                                  // the rest is longer now: five minutes
    // another PC on the deal sees the same count: it does not start again from nothing, and the third try is the last anywhere
    const home = searching(() => ({ text: 'ok', sources: [] }), 'lender step-in', recs, opts);
    await read(home);
    expect(sideAsks(home)).toBe(0);
    now += MIN; await read(home); expect(sideAsks(home)).toBe(1); expect(side().undescribed!.tries).toBe(3);
    now += 24 * 60 * MIN; await read(home); await read(s); expect(sideAsks(home) + sideAsks(s)).toBe(3);                         // a day later, on either PC: left alone
    expect(recs.d1.find((r) => r.name === FA.name)!).toMatchObject({ summary: 'A credit agreement.' }); expect(recs.d1.find((r) => r.name === FA.name)!.undescribed).toBeUndefined();
    // with nowhere shared to count them, the tries are counted for this run of the app, by the same rule
    now = Date.UTC(2026, 10, 11, 9);
    const lone = searching(
      () => ({ text: 'ok', sources: [] }),
      'lender step-in',
      { d1: [bare(SIDE, 'step-in')] },
      { ...opts, describes: 'here', library: [], },
    );
    await read(lone); await read(lone); expect(sideAsks(lone)).toBe(1); now += MIN; await read(lone); expect(sideAsks(lone)).toBe(2); now += 5 * MIN; await read(lone); expect(sideAsks(lone)).toBe(3); now += 60 * MIN; await read(lone); expect(sideAsks(lone)).toBe(3);
    // a document that cannot be sent at all is a failed try too, and costs no call
    const lost = { d1: [bare(SIDE, 'step-in')] };
    const gone = searching(() => ({ text: 'ok', sources: [] }), 'lender step-in', lost, {
      ...opts, library: [['side letter', 'letter agreement']],   // the side letter is core here
    });
    gone.svc.upload = async () => { throw new Error('too large'); }; await gone.ai.answer(ask('Lender step-in?')); await gone.ai.described('d1'); expect(gone.describeCalls.length).toBe(0); expect(lost.d1[0].undescribed).toMatchObject({ tries: 1 });
  });

  it('every call is counted by what it was for and which model took it, and each run reports its own', async () => {
    // the search helper's first answer cannot be read: it is sent back once
    const fix = () => ({ text: 'ok', sources: [] });
    const reply = (_c: Call, n: number) => (n === 1 ? 'not json at all' : { text: 'ok', sources: [] });
    const query = (c: Call) => c.prompt.includes('And the margin?') ? 'margin' : 'lock-up ratio';
    const s = searching(reply, query, BARE(), { describes: true, fix });
    val(await s.ai.answer(ask('What is the lock-up ratio?'))); await s.ai.described('d1');
    const line = (e: UsageEntry) => e.calls.map((l) => `${l.kind}/${l.model} ×${l.calls} docs ${l.docs}`).sort();
    const run = (name: string, nth = 0) => s.usage.filter((e) => e.run === name)[nth];
    expect(s.usage.map((e) => [e.run, e.dealId]).sort()).toEqual([['answer', 'd1'], ['describe', 'd1']]); expect(run('answer').at).toMatch(/^2026-11-10T/);
    // the search helper reads the documents on the fast model; both main-session turns have no attached documents
    expect(line(run('answer')))
      .toEqual(['answer/thorough ×2 docs 0', 'fix/fast ×1 docs 0', 'search/fast ×1 docs 2']);
    expect(line(run('describe'))).toEqual(['describe/fast ×4 docs 4']);
    const search = run('answer').calls.find((l) => l.kind === 'search')!; expect(search.sent).toBe(s.calls[0].prompt.length); expect(search.received).toBe('not json at all'.length);
    const turn = run('answer').calls.find((l) => l.kind === 'answer')!;
    expect(turn.sent).toBe(s.turns.reduce((sum, c) => sum + c.prompt.length, 0));
    // the same run, again
    val(await s.ai.answer(ask('And the margin?')));
    expect(line(run('answer', 1))).toEqual(['answer/thorough ×2 docs 0', 'search/fast ×1 docs 1']);
    // and the whole, since the app started
    expect(s.ai.usage().map((l) => `${l.kind}/${l.model} ×${l.calls}`).sort())
      .toEqual(['answer/thorough ×4', 'describe/fast ×4', 'fix/fast ×1', 'search/fast ×2']);
    val(await s.ai.gaps('d1')); expect(s.usage.length).toBe(3);                                                                              // a run that asks no model reports nothing
  });
});

describe('the first pass', () => {
  it('the first pass checks the documents against the three layers of the checklist: a finding with its sources, a gap where there is no document, nothing for what is satisfied', async () => {
    const asked: unknown[] = [];
    const s = setup(usual, undefined, {
      flags: USUAL_FLAGS,
      checklist: (d) => {
        asked.push(d);
        return LIST;
      },
    });
    val(await s.repo.transaction({ writes: [{ kind: 'deal', id: 'd1', data: { id: 'd1', name: 'Project Proseware', product: 'Construction loan', sector: 'Onshore wind' }, expectedRev: null }], index: { dealId: '_', add: [{ kind: 'deal', id: 'd1' }] } })); val(await tomb(s.repo, 'f_gone', 'deleted by a person before', 'b4'));
    const r = val(await s.ai.firstPass('d1'));
    expect(asked).toEqual([{ id: 'd1', name: 'Project Proseware', product: 'Construction loan', sector: 'Onshore wind' }]);                                                             // the checklist is chosen outside: it is given the deal
    // one list, broad then product then sector, put to the agent four at a time; an item worded like an earlier one, or with an id already used, or with no id or no words, is not checked
    // the fast agent passes b2 and flags the other seven, which the standard model settles together on the documents
    // the agent cited; what it did not settle goes to it again, and only then to the thorough one; the three it says
    // need other documents are looked for again and settled once more; b2, the one pass (fewer than five, so all are
    // sampled), is confirmed last
    expect(s.calls.map((c) => [c.model, itemsIn(c).map((it) => idOf(it.text)).join()])).toEqual([
      ['standard', 'b1,b3,b4,p1,s1,s2,s3'], ['standard', 's2,s3'], ['thorough', 's2,s3'],
      ['standard', 'b3,p1,s1'], ['standard', 'b2'],
    ]);
    expect(sentNames(s.calls[0])).toEqual(['Credit Agreement.pdf', 'Information memorandum.pdf', 'Model v12.xlsx', 'Term sheet (signed).pdf']);      // the core documents first
    expect(sentNames(s.calls[2])).toEqual(sentNames(s.calls[0]));
    // the second turn is not a blind rerun: each item goes back with what was wrong with it and what was sent
    expect(s.calls[1].prompt).toContain(
      'This is a second look. Your first replies on these items could not be used. Put each right:\ns2: As a finding '
        + 'it needs at least one citation naming a document you were given, by its id, and a page that document has '
        + '(or a sheet and cell for a spreadsheet), and none of yours do. You sent: '
        + '{"id":"s2","result":"finding","title":"Debt sizing"',
    );
    expect(s.calls[1].prompt).toContain('\ns3: It was missing from your reply.');
    expect(sentNames(s.calls[1])).toEqual(sentNames(s.calls[0]));
    expect(s.calls[2].prompt).not.toContain('second look');
    expect(s.calls[0].prompt).toContain(`one of ${WORKSTREAMS.join(' | ')}, or "" when unsure`); expect(s.calls[0].prompt).toContain('HR & benefits');   // the firm's list, from the control file
    // what it leaves
    const stored = await storedFindings(s.repo);
    // findings have no code
    expect(stored.map((f) => [f.title, f.status, f.origin, f.reviewed, f.sources.length, 'code' in f])).toEqual([['Lock-up ratio differs between the credit agreement and the term sheet', 'open', 'ai', null, 2, false], ['Debt sizing in the model departs from the term sheet', 'open', 'ai', null, 2, false]]);
    expect(stored[0].body).toEqual(['The draft sets it at 1.25x. [1]', 'The term sheet has 1.30x. [2]']); expect(stored[0].sources[1]).toEqual({ doc: TS.name, loc: 'p. 3', docId: TS.docId }); expect(stored[0].id).toMatch(/^f_[0-9A-Z]{26}$/);
    expect(stored[1].sources).toEqual([{ doc: MODEL.name, loc: 'Debt!B2', docId: MODEL.docId }, { doc: TS.name, loc: 'p. 4', docId: TS.docId }]);
    expect(r.written).toEqual(stored.map((f) => f.id)); expect(s.announced).toEqual(r.written);
    expect(r.gaps).toEqual([{ title: 'An insurance advisor report covers the construction period' }, { title: 'Derivatives have been signed off by the directors' }, { title: 'The interconnection permit is in place' }]);   // the documents the agent read do not settle what each would need
    expect(r.unsettled).toEqual(['s3']);                                                                                                               // neither model gave a usable reply: not a finding, not a gap
    const before = s.calls.length; expect(val(await s.ai.gaps('d1'))).toEqual(r.gaps); expect(s.calls.length).toBe(before);                              // gaps cost no call
  });

  it('an item is not closed on a report of other documents: the agent opens the folder that holds them, reads them, and the standard model judges those', async () => {
    const P1 = doc(11, 'ENV-2024-0043.pdf', { rel: '05 Permits/ENV-2024-0043.pdf', pages: 6 }), P2 = doc(12, 'Scan 7.pdf', { rel: '05 Permits/Scan 7.pdf', pages: 3 }), LUNCH = doc(13, 'Lunch menu.pdf', { rel: '09 Misc/Lunch menu.pdf' });
    const agent = [{ tool: 'open_folder', folder: 'vdr/05 Permits' }, { tool: 'read', docs: ['vdr/05 Permits/ENV-2024-0043.pdf', 'vdr/05 Permits/Scan 7.pdf'] },
      { items: [{ id: 'x1', result: 'ok', where: [{ doc: P1.docId, page: 4 }, { doc: P2.docId, page: 1 }] }, { id: 'x2', result: 'gap', need: 'interconnection facilities study' }] }];
    // two passes (fewer than five) are both sampled: the gap is searched for once more, and again nothing is found
    const again = { items: [{ id: 'x2', result: 'gap', need: 'interconnection facilities study' }] };
    const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, result: 'finding', title: 'The environmental permit carries a noise condition', workstream: 'Environmental & social', body: ['Condition 4 limits night-time operation. [1] The scan repeats it. [2]'], next: 'Ask the technical advisor.', sources: [{ doc: tag(c, P1), page: 4 }, { doc: tag(c, P2), page: 1 }] })) }),
      { d1: [FA, TS, IM, MODEL, P1, P2, LUNCH] }, {
        agent: (_c, n) => agent[n - 1] ?? again,
        checklist: () => ({
          broad: [
            { id: 'x1', text: 'Every consent is in place and unconditional' },
            { id: 'x2', text: 'The link to the network is contracted' },
          ],
          product: [],
          sector: [],
        }),
      });
    await deal(s.repo);
    const r = val(await s.ai.firstPass('d1'));
    expect(s.agentCalls[1].prompt).toContain('vdr/05 Permits/Scan 7.pdf');                       // the folder's own files are listed, found by where they are
    expect(s.agentCalls[1].prompt).not.toContain('Lunch menu.pdf');
    expect(s.calls.length).toBe(1); expect(sentNames(s.calls[0])).toEqual(['ENV-2024-0043.pdf', 'Scan 7.pdf']); expect(s.calls[0].prompt).toContain('vdr/05 Permits/ENV-2024-0043.pdf (6 pages)');   // judged against what the agent cited, not the whole room
    expect(r.written.length).toBe(1); expect((await storedFindings(s.repo))[0].sources.map((x) => [x.doc, x.loc])).toEqual([['ENV-2024-0043.pdf', 'p. 4'], ['Scan 7.pdf', 'p. 1']]); expect(r.gaps).toEqual([{ title: 'The link to the network is contracted' }]);                // nothing in the room answers the second item: a gap
  });

  describe('model text longer than the target is sent back, never cut', () => {
    const long = 'It is set at 1.25x. '.repeat(2_000);                          // 40,000 characters
    const fits = ['The draft sets it at 1.25x. [1]'];
    const one = { broad: [{ id: 'x1', text: 'The lock-up ratio is agreed' }], product: [], sector: [] };
    const findingReply = (c: Call, body: string[]) => ({
      result: 'finding', title: 'The lock-up ratio is open', workstream: 'Legal', body, next: '',
      sources: [{ doc: tag(c, FA), page: 14 }],
    });
    // a check whose every item is a finding with this detail
    const findingsWith = (c: Call, body: string[]) => ({
      items: itemsIn(c).map((it) => ({ id: it.tag, ...findingReply(c, body) })),
    });
    const run = async (bodyFor: (n: number) => string[]) => {
      let n = 0;
      const s = setup((c) => (++n, findingsWith(c, bodyFor(n))), undefined, { checklist: () => one });
      await deal(s.repo);
      val(await s.ai.firstPass('d1'));
      return { s, stored: await storedFindings(s.repo) };
    };
    it('a finding whose detail runs over is asked for again and stored whole', async () => {
      const { s, stored } = await run((n) => (n === 1 ? [long] : fits));
      expect(s.calls.length).toBeGreaterThan(1);
      // asked again, with the reason
      expect(s.calls[1].prompt).toContain('Your last reply had a text over 29,490 characters');
      expect(stored.map((f) => f.body)).toEqual([fits]);
    });
    it('a finding whose detail always runs over is not stored, cut or whole, its item left unsettled', async () => {
      let n = 0;
      const s = setup((c) => (++n, findingsWith(c, [long])), undefined, { checklist: () => one });
      await deal(s.repo);
      const r = val(await s.ai.firstPass('d1'));
      expect(await storedFindings(s.repo)).toEqual([]);
      expect(r.written).toEqual([]);
      expect(r.unsettled).toEqual(['x1']);                                       // shown to the person as not settled
    });
    it('a reply cut off after a whole finding with detail over the target does not store that finding', async () => {
      let n = 0;
      // the long finding is followed by a whole second entry, so dropping the last whole entry does not drop it
      const cutOff = (c: Call) => {
        const rows = itemsIn(c).map((it) => ({ id: it.tag, ...findingReply(c, [long]) }));
        const whole = JSON.stringify({ items: [...rows, { id: 'filler', result: 'more', need: 'n' }] });
        return `${whole.slice(0, -2)},{"id": "x`;
      };
      const s = setup((c) => (++n === 1 ? cutOff(c) : findingsWith(c, fits)), undefined, { checklist: () => one });
      await deal(s.repo);
      val(await s.ai.firstPass('d1'));
      expect((await storedFindings(s.repo)).every((f) => f.body.join('\n\n').length <= 29_490)).toBe(true);
    });
    it('a reassessment whose detail runs over is asked for again, and fails if it always does', async () => {
      const good = (c: Call) => ({ body: fits, sources: [{ doc: tag(c, FA), page: 14 }] });
      const make = async (reply: (c: Call, n: number) => object) => {
        const s = setup(reply);
        await deal(s.repo);
        await finding(s.repo, 'f_1', 'Lock-up differs', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
        return s;
      };
      const over = (c: Call) => ({ ...good(c), body: [long] });
      const once = await make((c, n) => (n === 1 ? over(c) : good(c)));
      expect(val(await once.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).body).toEqual(fits);
      // sent back, saying why
      expect(once.calls[1].prompt).toContain('"body" has no paragraphs in it, or is over 29,490 characters');
      const never = await make(over);
      const r = await never.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
      expect(!r.ok && r.error.kind).toBe('failed');                                // a failed update, shown with Retry
      expect(!r.ok && r.error.message).toBeTruthy();
    });
    it('a draft that always runs over fails, never cut', async () => {
      const s = setup(() => ({ status: 'found', text: long, sources: [] }));
      const d = await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'Confirm the lock-up ratio.' });
      expect(!d.ok && d.error.kind).toBe('failed');                                // a failed draft, shown with Retry
      expect(!d.ok && d.error.message).toBeTruthy();
    });
    it('a merged answer over the target is asked for again, and fails if it always is', async () => {
      const i = { dealId: 'd1', question: 'When is COD?', app: 'COD is in March.', log: 'COD is March 3.' };
      const once = setup((_c, n) => ({ text: n === 1 ? long : 'COD is March 3.' }));
      expect(val(await once.ai.merge!(i))).toEqual({ text: 'COD is March 3.' });
      expect(once.calls[1].prompt).toContain('That cannot be used: "text" is empty or over 29,490 characters');
      const never = setup(() => ({ text: long }));
      const r = await never.ai.merge!(i);
      expect(!r.ok && r.error.kind).toBe('failed');
      expect(!r.ok && r.error.message).toBe('The AI’s reply could not be used');
    });
  });

  it('a quote the model gives for a place cited twice is stored exactly as given, edge spaces included', async () => {
    const quote = '  Lock-up Ratio means 1.25:1\n';
    const one = { broad: [{ id: 'x1', text: 'The lock-up ratio is agreed' }], product: [], sector: [] };
    const sources = (c: Call) => [{ doc: tag(c, FA), page: 14 }, { doc: tag(c, FA), page: 14, quote }];
    const body = ['It is set at 1.25x. [1] And again. [2]'];
    const finding = (c: Call) => ({
      result: 'finding', title: 'The lock-up ratio is open', workstream: 'Legal', body, next: '', sources: sources(c),
    });
    const answer = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...finding(c) })) });
    const s = setup(answer, undefined, { checklist: () => one });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    expect((await storedFindings(s.repo))[0].sources.map((x) => x.quote)).toEqual([quote]);
  });

  it('an item a blackline alone supports is never settled; with its clean draft cited too, it is', async () => {
    const BL = doc(74, 'Credit Agreement (blackline).pdf', { pages: 30, summary: 'The lock-up ratio agreed, as changed.' }); const one = { broad: [{ id: 'k1', text: 'The lock-up ratio is agreed' }], product: [], sector: [] };
    const run = async (cite: (c: Call) => object[]) => { const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...(c.prompt.includes('Add "where"') ? { result: 'ok', where: cite(c) } : { result: 'ok' }) })) }), { d1: [FA, BL] }, { checklist: () => one }); await deal(s.repo); return { r: val(await s.ai.firstPass('d1')), s }; };
    const only = await run((c) => [{ doc: tag(c, BL), page: 2 }]);
    expect(only.s.calls.every((c) => sentNames(c).includes(BL.name) && sentNames(c).includes(FA.name))).toBe(true); expect(only.r).toEqual({ written: [], gaps: [{ title: 'The lock-up ratio is agreed' }], unsettled: [], marked: [] });
    const both = await run((c) => [{ doc: tag(c, BL), page: 2 }, { doc: tag(c, FA), page: 14 }]);
    expect(both.r).toEqual({ written: [], gaps: [], unsettled: [], marked: [] });
  });
  it('a blackline not shown to be against this deal’s draft never settles an item or raises a finding by itself; ' +
    'beside one of this deal’s own documents it may', async () => {
    const PRE = doc(81, 'Credit Agreement (blackline).pdf', { pages: 40, summary: 'The lock-up ratio changes.' });
    const one = { broad: [{ id: 'k1', text: 'The lock-up ratio is agreed' }], product: [], sector: [] };
    const run = async (answer: (c: Call) => object) => { const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...answer(c) })) }), { d1: [FA, PRE] }, { checklist: () => one }); await deal(s.repo); return { r: val(await s.ai.firstPass('d1')), s }; };
    const ok = (cite: (c: Call) => object[]) => (c: Call) => (c.prompt.includes('Add "where"') ? { result: 'ok', where: cite(c) } : { result: 'ok' });
    const only = await run(ok((c) => [{ doc: tag(c, PRE), page: 2 }]));
    expect(only.r).toEqual({ written: [], gaps: [{ title: 'The lock-up ratio is agreed' }], unsettled: [], marked: [] });
    expect((await run(ok((c) => [{ doc: tag(c, PRE), page: 2 }, { doc: tag(c, FA), page: 14 }]))).r).toEqual({ written: [], gaps: [], unsettled: [], marked: [] });
    const finding = (cite: (c: Call) => object[]) => (c: Call) => ({ result: 'finding', title: 'Lock-up ratio is below market', workstream: 'Legal', body: ['It is 1.10x. [1]'], sources: cite(c) });
    expect((await run(finding((c) => [{ doc: tag(c, PRE), page: 2 }]))).r.written).toEqual([]);
    expect((await run(finding((c) => [{ doc: tag(c, PRE), page: 2 }, { doc: tag(c, FA), page: 14 }]))).r.written.length).toBe(1);
  });
  const title =
    'tells this deal’s own blackline from one not shown to be against this deal’s draft, ' +
    'and keeps today’s rules for its own';
  it(title, async () => {
    const OLD = doc(82, 'SPA.docx', { rel: 'Drafts/2026-03-01/SPA.docx' });
    const NEW = doc(83, 'SPA.docx', { rel: 'Drafts/2026-04-15/SPA.docx' });
    const OWN = doc(84, 'SPA Redline to SPA.pdf', { rel: 'Drafts/2026-04-15/SPA Redline to SPA.pdf', pages: 30 });
    const LT = doc(85, 'LTSA.pdf');
    const BETA = doc(86, 'Coho LTSA.pdf');
    const OTHER = doc(87, 'LTSA Redline to Coho LTSA.pdf', { pages: 30 });
    const s = setup(
      () => ({ text: 'ok', sources: [] }),
      { d1: [OLD, NEW, OWN, LT, BETA, OTHER] },
      {
        library: [],
        turn: (c) => ({
          text: 'Caps moved. [1] [2]',
          sources: [{ doc: tag(c, OWN), page: 3 }, { doc: tag(c, BETA), page: 4 }],
        }),
      },
    );
    const r = val(await s.ai.answer(ask('What changed?', { attachments: [{ doc: OWN.name, docId: OWN.docId }, { doc: OTHER.name, docId: OTHER.docId }, { doc: BETA.name, docId: BETA.docId }] })));
    const p = s.turns[0].prompt; const [own, other] = [tag(s.turns[0], OWN), tag(s.turns[0], OTHER)];
    expect(p).toContain(`${own} is a blackline: a comparison of two drafts with the changes marked`); expect(p).not.toContain(`${own} compares`);
    expect(p).toContain(
      `${other} compares its clean draft with another document, ` +
        'which may or may not be an earlier draft of this deal.',
    );
    expect(r.sources.map((x) => [x.doc, x.reading])).toEqual([[OWN.name, true], [BETA.name, undefined]]);
  });
  it('more than two sources that are never a main one wait behind this deal’s own documents in a ranking', async () => {
    const pres = [1, 2, 3, 4].map((n) =>
      doc(90 + n, `Lock-up Memo ${n} blackline.pdf`, { summary: 'Lock-up lock-up lock-up ratio.' }),
    );
    const s = searching(() => ({ text: 'ok', sources: [] }), 'lock-up ratio', { d1: [...pres, FA] }, {
      library: [], width: 3,
    });
    val(await s.ai.answer(ask('What is the lock-up ratio?'))); expect(sentNames(s.calls[0])).toEqual([FA.name, pres[0].name, pres[1].name].sort());
  });
  it('items go to the check agent four at a time', async () => {
    const many = Array.from({ length: 45 }, (_, i) => ({ id: `m${i}`, text: `Lock-up point ${i}` }));
    const asked: unknown[] = []; const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), undefined, { checklist: (d) => { asked.push(d); return { broad: many, product: [], sector: [] }; } }); await deal(s.repo);
    expect(val(await s.ai.firstPass('d1'))).toEqual({ written: [], gaps: [], unsettled: [], marked: [] });
    // the check agent takes them four at a time
    const firstTurns = s.agentCalls.filter((c) => /This is turn 1 of/.test(c.prompt));
    expect(firstTurns.map((c) => c.prompt.match(/^m\d+: /gm)!.length)).toEqual([4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 1]);
    // all 45 pass: the standard model sees only the sample (10 percent of them, at least 5, as shipped)
    expect(s.calls.map((c) => itemsIn(c).length)).toEqual([5]);
    expect(asked).toEqual([{ id: 'd1', name: 'Project Proseware', product: '', sector: '' }]);                                                        // a deal with no product or sector set says so, as empty words
  });

  it('on a data room nothing has described, the documents the agent reads are described as it reads them, and what the run cost is reported as one run', async () => {
    let described = 0; const agent = [{ tool: 'read', docs: ['Credit Agreement.pdf', 'Term sheet (signed).pdf'] }, { items: [{ id: 'b1', result: 'ok', where: [{ doc: FA.docId, page: 1 }] }] }];
    const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) }), BARE(), { describes: true, checklist: () => ({ broad: [LIST.broad[0]], product: [], sector: [] }),
      agent: (_c, n) => agent[n - 1], describe: (c) => { described++;
        return { summary: `This is ${/Describe the document (.*)\.\n/.exec(c.prompt)![1]}.`, keywords: [] }; } }); await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    expect(described).toBe(2); expect(s.svc.uploads).toBe(2);                                                                                          // the two documents read; nothing else left this PC
    expect(s.usage.map((e) => e.run).sort()).toEqual(['describe', 'firstPass']);
    expect(s.usage.find((e) => e.run === 'describe')!.calls.map((l) => `${l.kind}/${l.model} ×${l.calls} docs ${l.docs}`)).toEqual(['describe/fast ×2 docs 2']);
  });

  it('a run changes nothing that has not changed: only what was left unsettled is tried again, and an item with a finding is never checked twice', async () => {
    const recs = { d1: [FA, TS, IM, MODEL, SIDE, MINUTES] };
    let reading = usual;
    const base = agentReads(recs, USUAL_FLAGS);
    let arrived = false;
    // once the insurance report is there, the agent reads it and cites it for the insurance item alone
    const agent = (c: Call) => { const r = base(c) as { items?: { id: string; result: string; where?: unknown[] }[] }; if (!arrived) return r; if (/This is turn 1 of/.test(c.prompt)) return { tool: 'read', docs: ['vdr/Insurance advisor report.pdf'] };
      return { items: r.items!.map((i) => (i.id === 'b3' || i.id === 's3' ? i : { ...i, result: 'gap', where: [] })) }; };
    const s = setup((c) => reading(c), recs, { agent, checklist: () => LIST, affects: (c) => affectedMatching(c, /insurance/i) }); await deal(s.repo); val(await tomb(s.repo, 'f_gone', 'Deleted by a person before', 'b4'));
    const one = val(await s.ai.firstPass('d1')); const n1 = s.calls.length;
    const two = val(await s.ai.firstPass('d1'));
    expect(s.calls.slice(n1).map((c) => [c.model, itemsIn(c).map((it) => idOf(it.text)).join()])).toEqual([['standard', 's3'], ['standard', 's3'], ['thorough', 's3']]); expect(two).toEqual({ written: [], gaps: one.gaps, unsettled: ['s3'], marked: [] });
    // a person deletes one of its findings: it stays deleted
    const gone = one.written[0]; const goneItem = (val(await s.repo.get('finding', gone)) as any).itemId; val(await s.repo.transaction({ writes: [], deletes: [{ kind: 'finding', id: gone, expectedRev: 1 }], index: { dealId: 'd1', remove: [{ kind: 'finding', id: gone }] } })); val(await tomb(s.repo, gone, 'Lock-up ratio differs between the credit agreement and the term sheet', goneItem));
    // a new document arrives: only what it bears on is looked at again (the insurance gap), with what was left unsettled; nothing else is asked about twice
    const INS = doc(10, 'Insurance advisor report.pdf', { summary: 'Report of the insurance advisor on the construction period.', keywords: ['insurance', 'advisor'] }); recs.d1.push(INS); arrived = true; const n2 = s.calls.length;
    reading = (c) => itemReply(c, (id) => (id === 'b3' ? (has(c, INS) ? OK(c) : { result: 'more', need: 'insurance advisor report' }) : id === 's3' ? OK(c) : usualFor(id, c)));
    const three = val(await s.ai.firstPass('d1'));
    // the agent looks at both (what was never settled, and the insurance gap, for which it now cites a document) and
    // flags both, so the standard model settles them in one call. Not the capacity, the hedging or the grid permit:
    // the agent has nothing new for them
    expect(s.calls.slice(n2).map((c) => [c.model, itemsIn(c).map((it) => idOf(it.text)).join()]))
      .toEqual([['standard', 's3,b3']]);
    expect(three).toEqual({ written: [], gaps: [{ title: 'Derivatives have been signed off by the directors' }, { title: 'The interconnection permit is in place' }], unsettled: [], marked: [] });   // the insurance report is there now, so that gap has gone; the agent found nothing new for the other two
    expect((await storedFindings(s.repo)).map((f) => f.title)).toEqual(['Debt sizing in the model departs from the term sheet']);
  });

  it('what is settled is looked at again when something that bears on it changes: its wording, or a document it was checked against going', async () => {
    const recs = { d1: [FA, TS, IM, MODEL, SIDE, MINUTES] }; let list: Checklist = { broad: [LIST.broad[1], LIST.broad[2]], product: [], sector: [] };
    const reply = (c: Call) => itemReply(
      c,
      (id) => (id === 'b2' ? OK(c) : { result: 'more', need: 'insurance advisor report' }),
    );
    const s = setup(reply, recs, {
      flags: flagIds(['b3']),
      checklist: () => list,
      affects: () => ({ affected: [] }),
    });
    await deal(s.repo);
    expect(val(await s.ai.firstPass('d1')).gaps.length).toBe(1); const n1 = s.calls.length; const core1 = s.coreCalls.length;
    val(await s.ai.firstPass('d1')); expect(s.calls.length).toBe(n1); expect(s.coreCalls.length).toBe(core1);                                           // nothing has changed: nothing is asked, not even which documents are core
    // a document that says nothing to either item arrives: still nothing is asked
    recs.d1.push(doc(16, 'Lunch menu.pdf', { summary: 'Canteen menu.' })); val(await s.ai.firstPass('d1')); expect(s.calls.length).toBe(n1);
    // the memorandum the capacity item was checked against is withdrawn: that item is looked at again, the gap is not
    recs.d1.splice(recs.d1.indexOf(IM), 1);
    val(await s.ai.firstPass('d1'));
    // the fast model looks at it again, and as the only pass (under five, so all are sampled) the standard model
    // confirms it
    expect(s.calls.slice(n1).map((c) => [c.model, itemsIn(c).map((it) => idOf(it.text)).join()]))
      .toEqual([['fast', 'b2'], ['standard', 'b2']]);
    const n2 = s.calls.length;
    // the gap is reworded in the checklist: it is a new question
    list = { broad: [LIST.broad[1], { id: 'b3', text: 'An insurance advisor report covers construction and operation' }], product: [], sector: [] };
    val(await s.ai.firstPass('d1'));
    // flagged, the standard model says other documents would settle it, so it is searched for and settled once more
    expect(s.calls.slice(n2).map((c) => itemsIn(c).map((it) => it.text).join()))
      .toEqual(Array(2).fill('An insurance advisor report covers construction and operation'));
    expect(val(await s.ai.gaps('d1'))).toEqual([{ title: 'An insurance advisor report covers construction and operation' }]);
  });

  it('a reply that cannot be read is sent back to the model that wrote it, once, to be put right; only if that fails is it a failed run', async () => {
    const good = { text: 'It is 1.25x. [1]', sources: [{ doc: FA.docId, page: 14 }] };
    const badReply = 'Here you go: text = It is 1.25x [1], source D1 page 14';
    const s = searching(() => badReply, 'lock-up ratio', undefined, { fix: () => good });
    expect(val(await s.ai.answer(ask('What is the lock-up ratio?', { model: 'fast' }))).sources).toEqual([{ doc: 'Credit Agreement.pdf', loc: 'p. 14', docId: FA.docId }]);
    expect(s.calls.length).toBe(1); expect(fixesOf(s, 'text').map((c) => [c.model, c.files.length])).toEqual([['fast', 0], ['fast', 0]]);                     // the search helper's reading and the main session's turn: each by the same model, with no documents: a small call
    const shape = '{"tool": …} or {"text": "…", "sources": […], "offer": {…}}';
    expect(fixesOf(s, 'text')[1].prompt).toContain(`in this shape: ${shape}`);
    expect(fixesOf(s, 'text')[1].prompt).toContain('Here you go: text = It is 1.25x [1], source D1 page 14');
    // it is not asked to fix a reply that could be read, however loosely it was written
    const loose = searching(
      () =>
        "```json\n{'text': 'It is 1.25x. [1]', "
        + "'sources': [{'doc': 'vdr/Credit Agreement.pdf', 'page': 'p. 14',},],}\n```",
      'lock-up ratio',
    );
    expect(val(await loose.ai.answer(ask('What is the lock-up ratio?'))).sources.length).toBe(1);
    expect(fixesOf(loose, 'text').length).toBe(0);
    // the fix fails too: for a person's own choice of model that is the failure; for the backend's it is one failed run of two
    const bad = searching(() => 'no', 'lock-up');
    const a = await bad.ai.answer(ask('lock-up'));
    expect(!a.ok && a.error.kind).toBe('failed');
    expect([bad.calls.length, fixesOf(bad, 'text').length]).toEqual([1, 2]);
    const re = setup(() => 'no'); await deal(re.repo); await finding(re.repo, 'f_1', 'Lock-up differs', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
    expect((await re.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).ok).toBe(false); expect(re.calls.map((c) => c.model)).toEqual(['standard', 'standard', 'thorough']); expect(fixesOf(re, 'body').map((c) => c.model)).toEqual(['standard']);   // the first attempt is sent back to be put right, which is the cheapest cure; the attempts after it are not, so one failure is not paid for three times
    // a reply that reads but is thin is not something a fix can mend: no fix is asked for
    const thin = setup((c, n) => (n === 1 ? { body: [] } : { body: ['Still 1.25x. [1]'], sources: [{ doc: tag(c, FA), page: 14 }] })); await deal(thin.repo); await finding(thin.repo, 'f_1', 'Lock-up differs', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
    val(await thin.ai.reassess({ dealId: 'd1', findingId: 'f_1' })); expect(fixesOf(thin, 'body').length).toBe(0); expect(thin.calls.map((c) => c.model)).toEqual(['standard', 'standard']);
  });

  it('replies are read for what they say, not how neatly: loose citations, lists, ids and words are understood, and the rules on what counts still hold', async () => {
    // a document by its id, by name or by path; a page as words; one source not in a list; a sheet and cell apart
    const s = searching(
      (c) =>
        'Sure!\n{"text": ["It is 1.25x. [1]", "The term sheet agrees. [2] The model too. [3] And the memorandum. [4] '
        + 'Not this. [5] Nor this. [6]"], '
        + `"sources": [{"document": "${tag(c, FA)}", "page": "p. 14"}, `
        + '{"doc": "vdr/Term sheet (signed).pdf", "page": "3-4"}, '
        + `{"doc": "${tag(c, MODEL)}", "sheet": "Debt", "cell": "B20"}, `
        + '{"doc": "vdr/Information memorandum.pdf", "page": "7"}, '
        + `{"doc": "${tag(c, FA)}", "page": "clause 14.2"}, {"doc": "${tag(c, TS)}", "page": 99}], `
        + '"need": "nothing more"}', 'lock-up ratio capacity',
    );
    const r = val(await s.ai.answer(ask('What is the lock-up ratio, and the capacity?')));
    expect(r.sources.map((x) => [x.doc, x.loc])).toEqual([['Credit Agreement.pdf', 'p. 14'], ['Term sheet (signed).pdf', 'p. 3'], ['Model v12.xlsx', 'Debt!B20'], ['Information memorandum.pdf', 'p. 7']]);
    expect(r.text).toBe('It is 1.25x. [1]\n\nThe term sheet agrees. [2] The model too. [3] And the memorandum. [4] Not this. Nor this.');                     // a clause number is still not a page, and a page the document does not have is still not a citation
    // a first pass sent as a bare list, each item by its id (#1162), results in capitals, the body as one string,
    // and the reply cut off in its last item
    // later calls: the cut item is cut again, one that needed other documents says so again, any other is satisfied
    const laterReply = (c: Call) => (itemsIn(c).some((it) => idOf(it.text) === 'b4')
      ? '[{"id": "b4", "result": "fin'
      : itemReply(c, (id) => (id === 'b3' ? { result: 'more', need: 'a permit' } : OK(c))));
    const f = setup(
      (c, n) =>
        n > 1
          ? laterReply(c)
          : `[{"id": "b1", "result": "OK", "where": {"document": "${tag(c, FA)}", "page": "p. 14", "quote": "1.25x"}}, `
            + '{"id": "b2", "result": " Finding ", "title": "Capacity differs", "workstream": "Commercial", '
            + '"body": "The memorandum says 100 MW. [1] The model uses 90. [2]", "next": "Ask.", '
            + `"sources": [{"doc": "${tag(c, IM)}", "page": "2"}, {"doc": "${tag(c, MODEL)}", "cell": "Debt!B2"}]}, `
            + '{"id": "b3", "result": "More", "need": ["a permit", "its conditions"]}, {"id": "b4", "result": "fin',
      undefined,
      { flags: flagIds(['b1', 'b2', 'b3', 'b4']), checklist: () => ({ broad: LIST.broad, product: [], sector: [] }) },
    );
    await deal(f.repo);
    const p = val(await f.ai.firstPass('d1'));
    expect((await storedFindings(f.repo)).map((x) => [x.title, x.body, x.sources.length])).toEqual([['Capacity differs', ['The memorandum says 100 MW. [1] The model uses 90. [2]'], 2]]);
    expect(p.gaps).toEqual([{ title: 'An insurance advisor report covers the construction period' }]); expect(p.unsettled).toEqual(['b4']);                // the item that was cut off is not guessed at: it is asked again, and here never completes
    // what could be read was kept; only the cut item went round again, alone (parts.ts), and cut off even alone it
    // is not asked again; the item that needs other documents is looked for and settled once more, alone
    expect(f.calls.map((c) => [c.model, itemsIn(c).length]))
      .toEqual([['standard', 4], ['standard', 1], ['standard', 1]]);
    expect(fixesOf(f, 'items').length).toBe(0);
    // items keyed by id
    const k = setup((c) => ({ items: { b1: OK(c), b2: OK(c) } }), undefined, {
      checklist: () => ({ broad: LIST.broad.slice(0, 2), product: [], sector: [] }),
      });
    await deal(k.repo);
    expect(val(await k.ai.firstPass('d1'))).toEqual({ written: [], gaps: [], unsettled: [], marked: [] }); expect(k.calls.length).toBe(1);
  });

  it('every PC on the deal shows the same gaps, and a PC that did not run the first pass does not run it again', async () => {
    const shared = new Mem(); const repo = memRepo(clock); await deal(repo);
    const both = { flags: USUAL_FLAGS, checklist: () => LIST, shared, repo };
    const office = setup(usual, undefined, { ...both, installId: 'office' });
    const home = setup(usual, undefined, { ...both, installId: 'home' });
    const r = val(await office.ai.firstPass('d1')); expect(shared.list()).toEqual(['checks-office-d1.jsonl']);
    expect(val(await home.ai.gaps('d1'))).toEqual(r.gaps); expect(home.calls.length).toBe(0);
    const again = val(await home.ai.firstPass('d1')); expect(home.calls.map((c) => itemsIn(c).map((it) => idOf(it.text)).join())).toEqual(['s3', 's3', 's3']); expect(again.gaps).toEqual(r.gaps);   // only the item left unsettled
    expect(shared.list().sort()).toEqual(['checks-home-d1.jsonl', 'checks-office-d1.jsonl']);                                                                 // each PC writes its own file, as with every shared file
    shared.append('checks-home-d1.jsonl', '{"v":1,"at":"2099-01-01T00:00:00.000Z","item":"s1","text":"The grid conn'); expect(val(await office.ai.gaps('d1'))).toEqual(r.gaps);   // a line cut short by a sync is skipped
    expect(val(await office.ai.gaps('d2'))).toEqual([]);
  });

  it('a copy of a check file that a sync client set aside in a conflict is read like any other, whatever it is called', async () => {
    const shared = new Mem(); const repo = memRepo(clock); await deal(repo);
    const both = { flags: USUAL_FLAGS, checklist: () => LIST, shared, repo };
    const office = setup(usual, undefined, { ...both, installId: 'office' });
    const home = setup(usual, undefined, { ...both, installId: 'home' });
    const r = val(await office.ai.firstPass('d1')); expect(r.gaps.length).toBeGreaterThan(0);
    for (const copy of ['checks-office-d1-PC-A.jsonl', 'checks-office-d1 (1).jsonl', 'checks-office-d1 - Copy.jsonl']) {
      // the office's lines survive only in the copy: the main file is the cloud's older, empty one
      const text = shared.read('checks-office-d1.jsonl')!; for (const n of shared.list()) if (n !== 'checks-office-d1.jsonl') shared.files.delete(n);
      shared.files.set(copy, text); shared.files.set('checks-office-d1.jsonl', '');
      expect(val(await home.ai.gaps('d1'))).toEqual(r.gaps);
      shared.files.set('checks-office-d1.jsonl', text); shared.files.delete(copy);
    }
    shared.files.set('checks-office-d10.jsonl', shared.read('checks-office-d1.jsonl')!.replace(/s1/g, 'zz')); expect(val(await home.ai.gaps('d1'))).toEqual(r.gaps);   // another deal's file is not read
  });

  it('a run always gets to the end; when the service cannot be reached it stops, and the next run carries on from there', async () => {
    let down = false;
    const script = (c: Call) => {
      if (down && itemsIn(c).some((it) => idOf(it.text) === 's1')) {
        const e: any = new Error('ECONNREFUSED');
        e.code = 'unreachable';
        throw e;
      }
      return usual(c);
    };
    const s = setup(script, undefined, { flags: USUAL_FLAGS, checklist: () => LIST, batch: 4 });
    await deal(s.repo);
    down = true; const r = await s.ai.firstPass('d1'); expect(!r.ok && r.error.kind).toBe('unreachable');
    // the first four items were dealt with (no person has deleted that title on this deal): the fast look took every
    // item, then the standard model took the flagged ones four at a time, and the second four were not reached
    expect((await storedFindings(s.repo)).map((f) => f.title)).toEqual([
      'Lock-up ratio differs between the credit agreement and the term sheet',
      'Deleted by a person before',
    ]);
    // what is known so far
    expect(val(await s.ai.gaps('d1'))).toEqual([
      { title: 'An insurance advisor report covers the construction period' },
      { title: 'Derivatives have been signed off by the directors' },
    ]);
    down = false; const n = s.calls.length; const next = val(await s.ai.firstPass('d1'));
    expect(itemsIn(s.calls[n]).map((it) => idOf(it.text))).toEqual(['s1', 's2', 's3']);
    expect(next.written.length).toBe(1);
    expect(next.gaps.length).toBe(3);
    // a call that fails for another reason does not stop the run: its items are left unsettled
    const broke = setup(() => { throw new Error('500'); }, undefined, { retry: { retries: 0 }, checklist: () => ({ broad: LIST.broad.slice(0, 2), product: [], sector: [] }) }); await deal(broke.repo);
    expect(val(await broke.ai.firstPass('d1'))).toEqual({ written: [], gaps: [], unsettled: ['b1', 'b2'], marked: [] }); expect(broke.calls.map((c) => c.model)).toEqual(['standard', 'standard', 'thorough']);
  });

  it('with no checklist, an empty one or no documents, nothing is checked; a deal with no core documents is checked against what answers to each item', async () => {
    const none = setup(usual); await deal(none.repo); expect(val(await none.ai.firstPass('d1'))).toEqual({ written: [], gaps: [], unsettled: [], marked: [] }); expect(val(await none.ai.gaps('d1'))).toEqual([]);
    const empty = setup(usual, undefined, { checklist: () => ({ broad: [], product: [], sector: [] }) }); await deal(empty.repo); expect(val(await empty.ai.firstPass('d1')).gaps).toEqual([]);
    const bare = setup(usual, { d1: [] }, { checklist: () => LIST }); await deal(bare.repo); expect(val(await bare.ai.firstPass('d1')).gaps).toEqual([]);     // nothing indexed is not forty gaps
    expect(none.calls.length + empty.calls.length + bare.calls.length + none.coreCalls.length + bare.coreCalls.length).toBe(0);
    const lost = setup(usual, undefined, { checklist: () => { throw new Error('file missing'); } });
    await deal(lost.repo);
    const first = await lost.ai.firstPass('d1');
    expect(!first.ok && first.error.message).toBe('The checklist could not be read: file missing');
    const noDeal = await setup(usual, undefined, { checklist: () => LIST }).ai.firstPass('d1'); expect(!noDeal.ok && noDeal.error.kind).toBe('notFound');
    // only minor documents: the agent reads them and cites them for the items
    const minorReply = (c: Call) => ({
      items: itemsIn(c).map((it) => ({
        id: it.tag,
        ...(/hedging/.test(it.text) ? OK(c) : { result: 'more', need: 'insurance advisor report' }),
      })),
    });
    const minorList = () => ({
      broad: [LIST.broad[2]],
      product: [{ id: 'h1', text: 'The hedging strategy has been approved' }],
      sector: [],
    });
    const minor = setup(minorReply, { d1: [SIDE, MINUTES] }, { flags: flagIds(['b3']), checklist: minorList });
    await deal(minor.repo);
    expect(val(await minor.ai.firstPass('d1'))).toEqual({ written: [], gaps: [{ title: 'An insurance advisor report covers the construction period' }], unsettled: [], marked: [] });
    // the insurance item is flagged and the standard model says other documents would settle it, so it is settled
    // once more; the hedging item passes, and as the only pass (under five, so all are sampled) it is confirmed
    const minors = 'Board minutes March.pdf,Side letter.pdf';
    expect(minor.calls.map((c) => [itemsIn(c).map((it) => it.text.slice(0, 7)).join(), sentNames(c).join()]))
      .toEqual([['An insu', minors], ['An insu', minors], ['The hed', minors]]);
  });
});

// ── following a change through, and checking everything again ─────────────────────────────────────────────────────────
const TWELVE: Checklist = { broad: Array.from({ length: 12 }, (_, i) => ({ id: `i${i + 1}`, text: i === 0 ? 'The lock-up ratio is the same in the credit agreement and the term sheet' : `Point ${i + 1} of the finance documents is in order` })), product: [], sector: [] };
/** the fast agent flags item 1, the lock-up item, so that the standard model raises its finding; the rest pass */
const LOCKUP_FLAG = flagIds(['i1']);
const numOf = (text: string) => (/lock-up/.test(text) ? 1 : +/Point (\d+)/.exec(text)![1]);
/** a first pass that raises the lock-up finding on item 1 and is satisfied on the rest; `say` changes what later calls answer for an item */
const twelve = (say: (n: number, c: Call) => object | undefined = () => undefined) => (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...(say(numOf(it.text), c) ?? (numOf(it.text) === 1 ? LOCKUP(c) : OK(c))) })) });
const question = (repo: Repository, id: string, data: object) => repo.transaction({ writes: [{ kind: 'question', id, data: { id, dealId: 'd1', ...data }, expectedRev: null }], index: { dealId: 'd1', add: [{ kind: 'question', id }] } });
const findingData = async (repo: Repository, id: string) => (val(await repo.get('finding', id))!.envelope.data as { updated?: boolean; updatedWhy?: string; body: string[]; title: string; status: string; reviewed: unknown });

describe('when something changes', () => {
  it('new documents are followed through: the fast model says what they could affect, and a finding that no longer stands is marked for a person', async () => {
    const recs = { d1: [FA, TS, IM, MODEL] }; const NOTICE = doc(30, 'Offtake termination notice.pdf', { rel: 'Notes/Offtake termination notice.pdf', pages: 2, summary: 'Notice terminating the offtake agreement.' });
    let stands = false;
    const s = setup(twelve(), recs, {
      flags: LOCKUP_FLAG,
      checklist: () => TWELVE,
      affects: (c) => affectedAs(c, 'F1 N1', 'C7'),
      verify: () => ({ stands }),
    });
    await deal(s.repo);
    const first = val(await s.ai.firstPass('d1')); expect(first.written.length).toBe(1); expect(first.marked).toEqual([]); expect(s.affectCalls.length + s.verifyCalls.length).toBe(0);   // nothing has changed yet: nothing to follow
    const f1 = first.written[0]; const n1 = s.calls.length; recs.d1.push(NOTICE);
    const next = val(await s.ai.firstPass('d1'));
    expect(s.affectCalls.map((c) => [c.model, c.files.length])).toEqual([['fast', 0]]);
    const notice = 'vdr/Notes/Offtake termination notice.pdf — Notice terminating the offtake agreement.';
    expect(s.affectCalls[0].prompt).toContain(notice);
    const lockUp = 'Lock-up ratio differs between the credit agreement and the term sheet';
    expect(s.affectCalls[0].prompt).toContain(`${f1}: ${lockUp}`);
    expect(s.affectCalls[0].prompt).toContain('i2: Point 2 of the finance documents is in order');
    // an item with a finding is the finding's business
    expect(s.affectCalls[0].prompt).not.toContain('The lock-up ratio is the same');
    // i8: no word in common with the notice, but the fast model saw the link. It still comes out satisfied, so it is
    // a pass; the only one, so in a sample pool under five, where all are sampled: the standard model confirms it
    const point8 = 'Point 8 of the finance documents is in order';
    expect(s.calls.slice(n1).map((c) => [c.model, itemsIn(c).map((it) => it.text).join()]))
      .toEqual([['fast', point8], ['standard', point8]]);
    expect(s.verifyCalls.map((c) => c.model)).toEqual(['fast', 'standard']); expect(sentNames(s.verifyCalls[1])).toEqual(expect.arrayContaining(['Credit Agreement.pdf', 'Term sheet (signed).pdf', 'Offtake termination notice.pdf']));   // the finding's own documents and the new one
    expect(s.verifyCalls.every((c) => !c.prompt.includes('"why"'))).toBe(true);   // the re-check asks only whether it stands: no reason nobody reads
    expect(next.marked).toEqual([f1]); expect(s.announced).toContain(f1);
    expect(await findingData(s.repo, f1)).toMatchObject({ updated: true, updatedWhy: 'Offtake termination notice.pdf arrived', status: 'open', reviewed: null, body: ['The draft sets it at 1.25x. [1]', 'The term sheet has 1.30x. [2]'] });   // marked, and not a word of it changed
    // a finding that still stands is left alone
    stands = true; recs.d1.push(doc(31, 'Offtake side letter.pdf', { summary: 'Side letter to the offtake agreement.' }));
    val(await s.repo.transaction({ writes: [{ kind: 'finding', id: f1, data: { ...(await findingData(s.repo, f1)), updated: false, updatedWhy: '' }, expectedRev: 2 }] }));
    const v = s.verifyCalls.length; expect(val(await s.ai.firstPass('d1')).marked).toEqual([]); expect((await findingData(s.repo, f1)).updated).toBe(false);
    expect(s.verifyCalls.slice(v).map((c) => c.model)).toEqual(['fast']);                                                                              // the fast model sees it stands: the standard model is not asked
  });

  it('a re-check always reads the new document that prompted it, even when the finding’s own sources fill the handful', async () => {
    const recs = { d1: [FA, TS, IM, MODEL] };
    const affects = (c: Call) => affectedMatching(c, /lock-up/i);
    const s = setup(twelve(), recs, { flags: LOCKUP_FLAG, width: 2, checklist: () => TWELVE, affects });
    await deal(s.repo);
    const f1 = val(await s.ai.firstPass('d1')).written[0]; expect(((await findingData(s.repo, f1)) as any).sources.length).toBeGreaterThanOrEqual(2);
    recs.d1.push(doc(35, 'Lock-up waiver letter.pdf', { summary: 'Lenders waive the lock-up ratio test.' })); val(await s.ai.firstPass('d1'));
    expect(s.verifyCalls.length).toBeGreaterThan(0); expect(s.verifyCalls[0].files.map((f) => fromStoreName(f.name)!.name)[0]).toBe('Lock-up waiver letter.pdf');
  });

  it('marks two independent same-name document arrivals and leaves a repeated poll alone (#326)', async () => {
    const recs = { d1: [FA, TS, IM, MODEL] };
    const { ai, repo } = setup(twelve(), recs, {
      flags: LOCKUP_FLAG,
      checklist: () => TWELVE,
      affects: (c) => affectedMatching(c, /lock-up/i),
      verify: () => ({ stands: false }),
    });
    await deal(repo);
    const [id] = val(await ai.firstPass('d1')).written;
    const name = 'Covenant notice.pdf';
    recs.d1.push(doc(52, name, { summary: 'The lock-up ratio is suspended for the current period.' }));
    expect(val(await ai.firstPass('d1')).marked).toEqual([id]);
    const first = val(await repo.get('finding', id))!;
    expect(val(await ai.firstPass('d1')).marked).toEqual([]);
    expect(val(await repo.get('finding', id))!.rev).toBe(first.rev);
    recs.d1.push(doc(53, name, { summary: 'The lock-up ratio is suspended for the following period.' }));
    expect(val(await ai.firstPass('d1')).marked).toEqual([id]);
    const second = val(await repo.get('finding', id))!;
    expect(second.rev).toBeGreaterThan(first.rev);
    expect(second.envelope.data).toMatchObject({ updated: true, updatedWhy: `${name} arrived` });
  });

  it('a draft fails, rather than throwing, when the model service cannot say which models it has', async () => {
    const s = setup(() => ({ status: 'found', text: 'x', sources: [] })); s.svc.models = async () => { const e: any = new Error('ECONNREFUSED'); e.code = 'unreachable'; throw e; };
    const d = await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'Confirm the lock-up ratio.' }); expect(!d.ok && d.error.kind).toBe('unreachable');
  });

  it('the fast model’s doubt alone marks nothing, and when it says nothing is affected a shared word sets off nothing', async () => {
    const recs = { d1: [FA, TS, IM, MODEL] };
    const s = setup(twelve(), recs, { flags: LOCKUP_FLAG, checklist: () => TWELVE,
      affects: (c, n) => (n === 1 ? affectedAs(c, 'F1') : { affected: [] }),
      verify: (c) => ({ stands: c.model !== 'fast' }) });
    await deal(s.repo);
    const f1 = val(await s.ai.firstPass('d1')).written[0]; recs.d1.push(doc(35, 'Lock-up waiver letter.pdf', { summary: 'Lenders waive the lock-up ratio test.' }));
    expect(val(await s.ai.firstPass('d1')).marked).toEqual([]); expect(s.verifyCalls.map((c) => c.model)).toEqual(['fast', 'standard']); expect((await findingData(s.repo, f1)).updated ?? false).toBe(false);
    const n = s.calls.length; const v = s.verifyCalls.length; recs.d1.push(doc(36, 'Finance documents index.pdf', { summary: 'Index of the finance documents and the lock-up ratio, point by point.' }));
    val(await s.ai.firstPass('d1')); expect(s.affectCalls.length).toBe(2); expect(s.calls.length).toBe(n); expect(s.verifyCalls.length).toBe(v);              // it shares words with every item and with the finding; the fast model said none is affected, and that is the answer
  });

  it.each([50, 100, 250])(
    'puts %i new documents to the fast model in one question' +
    ', as limits.arrivals says',
    async (arrivals) => {
    describing.arrivals = arrivals;
    const recs = { d1: [FA, TS, IM, MODEL] };
    const s = setup(twelve(), recs, { flags: LOCKUP_FLAG, checklist: () => TWELVE,
      affects: () => ({ affected: [] }), verify: () => ({ stands: true }) });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    await finding(s.repo, 'f_two', 'Second finding', { sources: [{ doc: IM.name, loc: 'p. 2', docId: IM.docId }] });
    const before = s.affectCalls.length;
    for (let k = 0; k < 250; k++) recs.d1.push(doc(500 + k, `Board pack ${k}.pdf`, { summary: 'Everything at once.' }));
    val(await s.ai.firstPass('d1'));
    expect(s.affectCalls.length - before).toBe(Math.ceil(250 / arrivals));
    describing.arrivals = 100;
  });

  it('lists arrivals and their attached files by the same displayed path', async () => {
    const recs = { d1: [FA, TS, IM, MODEL] };
    const s = setup(twelve(), recs, {
      flags: LOCKUP_FLAG, checklist: () => TWELVE,
      describes: true, affects: () => ({ affected: [], descriptions: [] }),
    });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    const rec = doc(52, 'Side letter.pdf', { folder: ATTACHED, rel: 'd1/arrivals-install/letter.pdf' });
    recs.d1.push(rec);
    val(await s.ai.firstPass('d1'));
    const prompt = s.affectCalls[0].prompt;
    expect(prompt.match(/Attachments\/Side letter\.pdf/g)).toHaveLength(2);
    expect(prompt).not.toMatch(/@attachments|d1\/arrivals-install/);
  });

  it('one batch of new documents is one question; everything it is said to affect is looked at, by the fast model first; and nothing written sets off more', async () => {
    const recs = { d1: [FA, TS, IM, MODEL] };
    const s = setup(twelve(), recs, { flags: LOCKUP_FLAG, checklist: () => TWELVE,
      affects: (c) => affectedAs(c, 'F2', 'F1', 'F3', 'C4', 'C1', 'C9', 'C2', 'C6', 'C11'),
      verify: (c) => ({ stands: !c.prompt.includes('Second finding') }) });
    await deal(s.repo);
    const f1 = val(await s.ai.firstPass('d1')).written[0];
    await finding(s.repo, 'f_two', 'Second finding', { sources: [{ doc: IM.name, loc: 'p. 2', docId: IM.docId }] }); await finding(s.repo, 'f_three', 'Third finding', { sources: [{ doc: FA.name, loc: 'p. 9', docId: FA.docId }] });
    const n = s.calls.length; recs.d1.push(doc(40, 'Board pack.pdf', { summary: 'Everything at once.' }), doc(41, 'Second pack.pdf', { summary: 'More of everything.' }));
    const r = val(await s.ai.firstPass('d1'));
    expect(s.affectCalls.length).toBe(1); expect(s.affectCalls[0].prompt).toContain('Board pack.pdf'); expect(s.affectCalls[0].prompt).toContain('Second pack.pdf');   // one question for the whole batch, not one a document
    const looked = s.calls.slice(n);
    // all six items it named, in its order, in one call of the fast model: each still comes out as it was
    expect(looked.map((c) => [c.model, itemsIn(c).map((it) => numOf(it.text)).join()])[0])
      .toEqual(['fast', '5,2,10,3,7,12']);
    // all six are passes, so the sample takes the least of 5 (limits.sampleLeast, as shipped): which five depends on
    // the round, so only the count and the pool are checked
    expect(looked.map((c) => c.model)).toEqual(['fast', 'standard']);
    const sampled = itemsIn(looked[1]).map((it) => numOf(it.text));
    expect(sampled.length).toBe(5);
    expect(sampled.every((num) => [5, 2, 10, 3, 7, 12].includes(num))).toBe(true);
    expect(s.verifyCalls.map((c) => c.model)).toEqual(['fast', 'standard', 'fast', 'fast']); expect(r.marked).toEqual(['f_two']); expect((await findingData(s.repo, f1)).updated ?? false).toBe(false);   // all three findings: the fast model doubts one, and only that one goes to the standard model
    const again = s.calls.length + s.verifyCalls.length + s.affectCalls.length; expect(val(await s.ai.firstPass('d1')).marked).toEqual([]); expect(s.calls.length + s.verifyCalls.length + s.affectCalls.length).toBe(again);   // the mark it wrote, and the looks it took, start nothing further
  });

  it('the agent chooses what an unplaced finding is checked against; a vanished source is marked unasked', async () => {
    const recs = { d1: [FA, TS, IM, MODEL] };
    const WAIVER = 'Lock-up waiver letter.pdf';
    const base = agentReads(recs, LOCKUP_FLAG);
    // the agent of a re-check reads the waiver when it is there, and answers; the fast model never says what the arrivals affect
    const agent = (c: Call) => {
      if (!/raised on the deal earlier/.test(c.prompt)) return base(c);
      const id = /^(f_\w+): /m.exec(c.prompt)![1];
      const waiver = recs.d1.find((r) => r.name === WAIVER);
      const read = { tool: 'read', docs: waiver ? [roomPath(waiver)] : [] };
      return /This is turn 1 of/.test(c.prompt) ? read : { items: [{ id, result: 'ok' }] };
    };
    const verify = (c: Call) => ({ stands: !sentNames(c).includes(WAIVER) });
    const s = setup(twelve(), recs, { flags: LOCKUP_FLAG, checklist: () => TWELVE, agent, verify });
    await deal(s.repo);
    const f1 = val(await s.ai.firstPass('d1')).written[0];
    recs.d1.push(doc(32, 'Lunch menu.pdf', { summary: 'Canteen menu.' }));
    expect(val(await s.ai.firstPass('d1')).marked).toEqual([]);
    // looked at again, and it stands: the agent found nothing against it
    expect(s.verifyCalls.length).toBeGreaterThan(0);
    recs.d1.push(doc(33, WAIVER, { summary: 'Lenders waive the lock-up ratio test.' }));
    expect(val(await s.ai.firstPass('d1')).marked).toEqual([f1]);
    expect((await findingData(s.repo, f1)).updatedWhy).toBe('Check of everything');
    const t = setup(twelve(), { d1: [FA, TS, IM, MODEL] }, { flags: LOCKUP_FLAG, checklist: () => TWELVE });
    await deal(t.repo);
    const g1 = val(await t.ai.firstPass('d1')).written[0];
    t.recs.d1.splice(t.recs.d1.indexOf(TS), 1); const v = t.verifyCalls.length;
    expect(val(await t.ai.firstPass('d1')).marked).toEqual([g1]); expect((await findingData(t.repo, g1)).updatedWhy).toBe('A document it cites is no longer in the data room'); expect(t.verifyCalls.length).toBe(v);
  });

  it('a response on a question linked to a finding goes with its reassessment, named as a response and not cited as a document', async () => {
    const s = setup((c) => ({ body: ['The response to Q12 confirms 1.25x was agreed. The draft says the same. [1]'], sources: [{ doc: tag(c, FA), page: 14 }] })); await deal(s.repo);
    await finding(s.repo, 'f_1', 'Lock-up differs', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
    val(await question(s.repo, 'q_12', { n: 12, text: 'Which lock-up ratio was agreed?', response: 'The agreed ratio is 1.25x;\nthe term sheet is out of date.', respondedBy: 'Sponsor counsel', responded: '2026-11-10', linkedFinding: 'f_1' }));
    val(await question(s.repo, 'q_13', { n: 13, text: 'Not answered yet', response: '  ', linkedFinding: 'f_1' })); val(await question(s.repo, 'q_14', { n: 14, text: 'About something else', response: 'Unrelated.', linkedFinding: 'f_2' })); val(await question(s.repo, 'q_15', { n: 15, text: 'Linked to nothing', response: 'Also unrelated.' }));
    expect(val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }))).toEqual({ body: ['The response to Q12 confirms 1.25x was agreed. The draft says the same. [1]'], sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
    expect(s.calls[0].prompt).toMatch(fenced([
      'q_12: Which lock-up ratio was agreed?',
      'Response to q_12 from Sponsor counsel, 2026-11-10: The agreed ratio is 1.25x; the term sheet is out of date.',
    ].join('\n')));
    expect(s.calls[0].prompt).toContain(
      'Take these into account. A response is not a document: refer to it as "response <id>", '
        + 'with the id its question is shown by, and give it no [n] marker.',
    );
    expect(s.calls[0].prompt).not.toMatch(/Q13|Q14|Q15|Unrelated/);
    // a response that was an AI draft from the data room is said to be one, not passed off as received from the firm
    // (no separate "closed internally")
    val(
      await question(s.repo, 'q_16', {
        n: 16,
        text: 'What does the draft set?',
        response: 'The draft sets 1.25x.',
        respondedBy: '[firm name]',
        responded: '2026-11-12',
        linkedFinding: 'f_1',
        provenance: { origin: 'ai', sources: [], actor: 'adoe', at: '2026-11-12T10:00:00.000Z' },
      }),
    );
    val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
    const drafted = 'Response to q_16 (drafted by AI from the data room, not received from anyone), 2026-11-12';
    expect(s.calls.at(-1)!.prompt).toContain(`${drafted}: The draft sets 1.25x.`);
    const none = setup((c) => ({ body: ['Still so. [1]'], sources: [{ doc: tag(c, FA), page: 14 }] })); await deal(none.repo); await finding(none.repo, 'f_1', 'Lock-up differs', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
    val(await none.ai.reassess({ dealId: 'd1', findingId: 'f_1' })); expect(none.calls[0].prompt).not.toContain('Responses received');
  });

  it('a reassessment shows the model each question by its id, never its number (#1105)', async () => {
    const revenue = qid(3);
    const sources = (c: Call) => [{ doc: tag(c, FA), page: 14 }];
    // amounts in rand ("R1.2 billion") are the documents' own words, never a question
    const said = `Revenue fell, per response ${revenue}; the tariff is R1.2 billion and capex R50 million. [1]`;
    const reply = (c: Call) => ({ body: [said], sources: sources(c) });
    const s = setup(reply);
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Revenue below plan', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
    const fell = { n: 3, text: 'How did revenue move?', response: 'Revenue fell in Q3 2026.', linkedFinding: 'f_1' };
    val(await question(s.repo, revenue, fell));
    const reassessed = val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
    const kept = 'Revenue fell, per the response to Q3; the tariff is R1.2 billion and capex R50 million. [1]';
    expect(reassessed.body).toEqual([kept]);
    const prompt = s.calls[0].prompt;
    expect(prompt).toContain(`${revenue}: How did revenue move?\nResponse to ${revenue}: Revenue fell in Q3 2026.`);
    expect(prompt).not.toMatch(/^[QR]\d+:|Response to [QR]\d/m);
  });

  it('a reassessment naming a question id it was not shown is asked again (#1105)', async () => {
    const revenue = qid(3);
    const sources = (c: Call) => [{ doc: tag(c, FA), page: 14 }];
    const said = (n: number) => `Revenue fell, per response ${n === 1 ? qid(99) : revenue}. [1]`;
    const s = setup((c, n) => ({ body: [said(n)], sources: sources(c) }));
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Revenue below plan', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
    const fell = { n: 3, text: 'How did revenue move?', response: 'Revenue fell.', linkedFinding: 'f_1' };
    val(await question(s.repo, revenue, fell));
    const reassessed = val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
    expect(reassessed.body).toEqual(['Revenue fell, per the response to Q3. [1]']);
    expect(s.calls.length).toBe(2);
    expect(s.calls[1].prompt).toBe(s.calls[0].prompt + NAMED_UNGIVEN(qid(99)));
  });

  it.each([['its own thorough model', 'thorough'], ['the standard model as its thorough one', 'standard']])(
    'a reassessment still naming an unshown question id when its tries run out fails, with %s (#1105)',
    async (_label, thorough) => {
      const sources = (c: Call) => [{ doc: tag(c, FA), page: 14 }];
      const s = setup((c) => ({ body: [`Revenue fell, per response ${qid(99)}. [1]`], sources: sources(c) }));
      s.svc.offered = { ...s.svc.offered, thorough };
      await deal(s.repo);
      const cited = [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }];
      await finding(s.repo, 'f_1', 'Revenue below plan', { sources: cited });
      const fell = { n: 3, text: 'How did revenue move?', response: 'Revenue fell.', linkedFinding: 'f_1' };
      val(await question(s.repo, qid(3), fell));
      expect((await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).ok).toBe(false);
      expect(JSON.stringify(val(await s.repo.get('finding', 'f_1')))).not.toContain(qid(99));
    },
  );

  it('a JSON repair of a reassessment that names a question id it was not shown is never used (#1105)', async () => {
    // the reply cannot be read as JSON; its repair cites the document the reply named, and an unshown question id
    const named = (c: Call) => {
      const doc = new RegExp(`Source: (${LISTED_ID})`).exec(c.prompt)?.[1];
      return { body: [`Revenue fell, per response ${qid(99)}. [1]`], sources: [{ doc, page: 14 }] };
    };
    const s = setup((c) => `Revenue fell. Source: ${tag(c, FA)}`, undefined, { fix: named });
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Revenue below plan', { sources: [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }] });
    const fell = { n: 3, text: 'How did revenue move?', response: 'Fell.', linkedFinding: 'f_1' };
    val(await question(s.repo, qid(3), fell));
    expect((await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).ok).toBe(false);
    expect(s.fixCalls.length).toBeGreaterThan(0);
  });

  it.each([20, 50, 150])('asks about responses %i at a time, as limits.heardBatch says', async (batch) => {
    describing.heard = batch;
    const s = setup(() => ({}), undefined, { shared: new Mem(), installId: 'office', hears: () => ({ affected: [] }) });
    await deal(s.repo); await finding(s.repo, 'f_1', 'Lock-up differs');
    for (let k = 1; k <= 300; k++) {
      val(
        await question(s.repo, `q_${k}`, {
          n: k,
          text: `Question ${k}?`,
          response: `Response ${k}.`,
          respondedBy: 'Sponsor counsel',
          responded: '2026-11-10',
        }),
      );
    }
    val(await s.ai.responses('d1'));
    expect(s.hearCalls).toHaveLength(Math.ceil(300 / batch));
    describing.heard = 50;
  });

  it('a response on a question linked to no finding is followed through like a new document: the fast model says which findings it could change, and one that no longer stands is marked', async () => {
    const shared = new Mem(); const src = [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }];
    const s = setup((c) => ({ body: ['Settled by the response to Q12. [1]'], sources: [{ doc: tag(c, FA), page: 14 }] }), undefined, { shared, installId: 'office',
      hears: (_c, n) => ({ affected: n === 1 ? ['f_1 q_12', 'f_2 q_15'] : [] }),
      verify: (c) => (c.model === 'fast' && c.prompt.includes('Title: Lock-up differs')
        ? { stands: false }
        : c.model === 'standard' ? { stands: false } : { stands: true }) });
    await deal(s.repo); await finding(s.repo, 'f_1', 'Lock-up differs', { sources: src }); await finding(s.repo, 'f_2', 'Hedging not approved', { sources: src }); await finding(s.repo, 'f_3', 'Closed already', { status: 'closed', sources: src });
    val(await question(s.repo, 'q_12', { n: 12, text: 'Which lock-up ratio was agreed?', response: 'The agreed ratio is 1.25x; the term sheet is out of date.', respondedBy: 'Sponsor counsel', responded: '2026-11-10' }));
    val(await question(s.repo, 'q_13', { n: 13, text: 'Not answered yet', response: ' ' })); val(await question(s.repo, 'q_14', { n: 14, text: 'Tied to a finding', response: 'The app marks that one itself.', linkedFinding: 'f_2' })); val(await question(s.repo, 'q_15', { n: 15, text: 'Has the board approved the hedging?', response: 'Not yet.' }));
    expect(val(await s.ai.responses('d1'))).toEqual({ heard: ['q_12', 'q_15'], marked: ['f_1'] });
    // one question to the fast model, with no documents: the two responses tied to nothing, and the open findings
    expect(s.hearCalls.length).toBe(1); expect(s.hearCalls[0].model).toBe('fast'); expect(s.hearCalls[0].files).toEqual([]);
    expect(s.hearCalls[0].prompt).toContain([
      'q_12: Which lock-up ratio was agreed?',
      'Response to q_12 from Sponsor counsel, 2026-11-10: The agreed ratio is 1.25x; the term sheet is out of date.',
      'q_15: Has the board approved the hedging?',
      'Response to q_15: Not yet.\n',
    ].join('\n'));
    expect(s.hearCalls[0].prompt).toContain('f_1: Lock-up differs\nf_2: Hedging not approved\n');
    expect(s.hearCalls[0].prompt).toContain('Reply as JSON: {"affected": ["<finding id> <question id>"]}');
    expect(s.hearCalls[0].prompt).not.toMatch(/Q\d|Tied to a finding|Closed already/);
    // each finding it named was looked at with its response beside it, by the fast model first; only the one that doubted went to the standard model
    const firstResponse = (c: { prompt: string }) => /Response to q_\d+[^:]*: (.*)/.exec(c.prompt)![1];
    expect(s.verifyCalls.map((c) => [c.model, /Title: (.*)/.exec(c.prompt)![1], firstResponse(c)])).toEqual([
      ['fast', 'Lock-up differs', 'The agreed ratio is 1.25x; the term sheet is out of date.'],
      ['standard', 'Lock-up differs', 'The agreed ratio is 1.25x; the term sheet is out of date.'],
      ['fast', 'Hedging not approved', 'The app marks that one itself.'],
    ]);
    // its own linked response, and the one said to bear on it
    expect(s.verifyCalls[2].prompt).toContain('Response to q_15: Not yet.');
    const f = async (id: string) => val(await s.repo.get('finding', id))!.envelope.data as { updated?: boolean; updatedWhy?: string; title: string; body: string[] };
    expect(await f('f_1')).toMatchObject({ updated: true, updatedWhy: 'Response received on Q12', updatedOn: { questions: ['q_12'] }, title: 'Lock-up differs', body: ['As written. [1]'] });   // which question, by id as well as in words expect((await f('f_2')).updated).toBeUndefined(); expect(s.announced).toEqual(['f_1']);
    expect(s.usage.at(-1)!.run).toBe('responses'); expect(s.usage.at(-1)!.calls.map((l) => `${l.kind}/${l.model} ×${l.calls}`).sort()).toContain('affects/fast ×1');
    // asked again, nothing is new: no model is asked. Another PC on the deal knows it too.
    const before = s.svc.calls.length; expect(val(await s.ai.responses('d1'))).toEqual({ heard: [], marked: [] }); expect(s.svc.calls.length).toBe(before);
    const home = setup(() => ({}), undefined, { shared, installId: 'home', repo: s.repo }); expect(val(await home.ai.responses('d1'))).toEqual({ heard: [], marked: [] }); expect(home.svc.calls.length).toBe(0);
    // when a person reassesses the finding, the response that set it off is read with it, though the question is tied to nothing
    val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }));
    const counsel = 'Response to q_12 from Sponsor counsel, 2026-11-10';
    expect(s.calls.at(-1)!.prompt).toContain(`${counsel}: The agreed ratio is 1.25x; the term sheet is out of date.`);
    expect(s.calls.at(-1)!.prompt).not.toContain('Has the board approved the hedging?');
    // a response reworded is a new response; one left as it was is not
    val(await s.repo.transaction({ writes: [{ kind: 'question', id: 'q_15', data: { id: 'q_15', dealId: 'd1', n: 15, text: 'Has the board approved the hedging?', response: 'Approved on November 3.' }, expectedRev: 1 }] }));
    expect(val(await s.ai.responses('d1')).heard).toEqual(['q_15']); expect(s.hearCalls.length).toBe(2);
    expect(s.hearCalls[1].prompt).not.toContain('Which lock-up ratio was agreed?');
  });

  it('a look at responses naming a question id it was not shown is a failed reply, asked again (#1105)', async () => {
    const src = [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }];
    const named = (n: number) => ({ affected: [`f_1 ${n === 1 ? qid(99) : qid(12)}`] });
    const verify = () => ({ stands: false });
    const s = setup(() => ({}), undefined, { hears: (_c, n) => named(n), verify });
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Lock-up differs', { sources: src });
    val(await question(s.repo, qid(12), { n: 12, text: 'Which ratio?', response: '1.25x.' }));
    expect(val(await s.ai.responses('d1'))).toEqual({ heard: [qid(12)], marked: ['f_1'] });
    expect(s.hearCalls.length).toBe(2);
    // still naming it when its tries run out: the look failed, and the response is looked at the next time
    const still = setup(() => ({}), undefined, { hears: () => named(1) });
    await deal(still.repo);
    await finding(still.repo, 'f_1', 'Lock-up differs', { sources: src });
    val(await question(still.repo, qid(12), { n: 12, text: 'Which ratio?', response: '1.25x.' }));
    expect((await still.ai.responses('d1')).ok).toBe(false);
    expect(still.hearCalls.length).toBe(3);
  });

  it('a response mark adds its questions to an earlier one from responses, and leaves a mark set for another reason as it is', async () => {
    const src = [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }];
    const verify = (c: any) => ({ stands: c.model === 'never' });
    const opts = { hears: () => ({ affected: ['f_1 q_12'] }), verify };
    const data = async (s: any) => (val(await s.repo.get('finding', 'f_1')) as any).envelope.data as { updated?: boolean; updatedWhy?: string; updatedOn?: { questions: string[] } };
    // marked by a response to a question linked to it: the backend's mark adds Q12 to it
    const a = setup(() => ({}), undefined, opts); await deal(a.repo); await finding(a.repo, 'f_1', 'Lock-up differs', { sources: src, updated: true, updatedWhy: 'Response received on Q3', updatedOn: { questions: ['q_3'] } });
    val(await question(a.repo, 'q_12', { n: 12, text: 'Which ratio?', response: '1.25x.' })); expect(val(await a.ai.responses('d1')).marked).toEqual(['f_1']);
    expect(await data(a)).toMatchObject({ updated: true, updatedOn: { questions: ['q_3', 'q_12'] } });
    // marked by the check: the response does not take its place
    const b = setup(() => ({}), undefined, opts); await deal(b.repo); await finding(b.repo, 'f_1', 'Lock-up differs', { sources: src, updated: true, updatedWhy: 'A document it cites is no longer in the data room' });
    val(await question(b.repo, 'q_12', { n: 12, text: 'Which ratio?', response: '1.25x.' })); val(await b.ai.responses('d1'));
    const d = await data(b); expect(d).toMatchObject({ updated: true, updatedWhy: 'A document it cites is no longer in the data room' }); expect(d.updatedOn).toBeUndefined();
  });

  it('a mark that cannot be written leaves the work undone: the response is set against the finding again next time, and the finding is marked then', async () => {
    const src = [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }];
    const verify = () => ({ stands: false });
    const s = setup(() => ({}), undefined, { hears: () => ({ affected: ['f_1 q_12'] }), verify });
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Lock-up differs', { sources: src });
    val(await question(s.repo, 'q_12', { n: 12, text: 'Which ratio?', response: '1.25x.' }));
    const back = refuse(s.repo.shared, (t) => t.includes('"kind":"finding"'), quota);  // the shared folder takes no finding changes just now
    const first = await s.ai.responses('d1'); expect(first.ok).toBe(false);
    expect(((await s.repo.get('finding', 'f_1')) as any).value.envelope.data.updated).toBeUndefined();
    back();
    expect(val(await s.ai.responses('d1'))).toEqual({ heard: ['q_12'], marked: ['f_1'] });
  });

  it('a response is set against each open finding once: nothing to set it against costs nothing, a finding raised later is a new one to set it against, and a look that gave no answer is not a look', async () => {
    const q12 = { n: 12, text: 'Which lock-up ratio was agreed?', response: 'The agreed ratio is 1.25x.' }; const src = [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }];
    // no open findings: nothing to ask, and nothing written down, so the response is still there to be set against the first finding that is raised
    const empty = setup(() => ({})); await deal(empty.repo); val(await question(empty.repo, 'q_12', q12));
    expect(val(await empty.ai.responses('d1'))).toEqual({ heard: [], marked: [] }); expect(empty.svc.calls.length).toBe(0); expect(empty.usage).toEqual([]);
    await finding(empty.repo, 'f_1', 'Lock-up differs'); expect(val(await empty.ai.responses('d1'))).toEqual({ heard: ['q_12'], marked: [] }); expect(empty.hearCalls.length).toBe(1);
    // nothing said to be affected: the one call, no finding is looked at, and it is not asked again
    const none = setup(() => ({})); await deal(none.repo); await finding(none.repo, 'f_1', 'Lock-up differs'); val(await question(none.repo, 'q_12', q12));
    expect(val(await none.ai.responses('d1'))).toEqual({ heard: ['q_12'], marked: [] }); expect(none.svc.calls.length).toBe(1); expect(none.verifyCalls.length).toBe(0);
    expect(val(await none.ai.responses('d1'))).toEqual({ heard: [], marked: [] }); expect(none.svc.calls.length).toBe(1);
    // a finding raised afterwards: the same response is put to the fast model again, against that finding only
    await finding(none.repo, 'f_2', 'Hedging not approved'); expect(val(await none.ai.responses('d1')).heard).toEqual(['q_12']); expect(none.hearCalls.length).toBe(2);
    expect(none.hearCalls[1].prompt).toContain('f_2: Hedging not approved');
    expect(none.hearCalls[1].prompt).not.toContain('Lock-up differs');
    expect(val(await none.ai.responses('d1')).heard).toEqual([]);
    // the fast model doubts, the standard model does not: nothing is marked
    const doubt = setup(() => ({}), undefined, { hears: () => ({ affected: ['f_1'] }),
      verify: (c) => ({ stands: c.model !== 'fast' }) });
    await deal(doubt.repo);
    await finding(doubt.repo, 'f_1', 'Lock-up differs', { sources: src });
    val(await question(doubt.repo, 'q_12', q12));
    expect(val(await doubt.ai.responses('d1'))).toEqual({ heard: ['q_12'], marked: [] });
    expect(doubt.verifyCalls.map((c) => c.model)).toEqual(['fast', 'standard']);
    // named with no question: the response in the call goes beside it
    expect(doubt.verifyCalls[0].prompt).toContain('Response to q_12: The agreed ratio is 1.25x.');
    expect(val(await doubt.ai.responses('d1')).heard).toEqual([]);                                                                              // the standard model answered: that was a look
    // neither model gives a usable answer on the finding: that was not a look, and the next call tries again
    let ok = false;
    const unsure = () => (ok ? { stands: false } : 'no idea');
    const mute = setup(() => ({}), undefined, { hears: () => ({ affected: ['f_1 q_12'] }), verify: unsure });
    await deal(mute.repo);
    await finding(mute.repo, 'f_1', 'Lock-up differs', { sources: src });
    val(await question(mute.repo, 'q_12', q12));
    expect(val(await mute.ai.responses('d1'))).toEqual({ heard: ['q_12'], marked: [] }); ok = true; expect(val(await mute.ai.responses('d1'))).toEqual({ heard: ['q_12'], marked: ['f_1'] }); expect(mute.hearCalls.length).toBe(2);
    expect(val(await mute.ai.responses('d1')).heard).toEqual([]);
    // a reply that cannot be read, or a service that cannot be reached: nothing is recorded, and the next call asks again
    let n = 0; const bad = setup(() => ({}), undefined, { hears: () => (++n === 1 ? 'I cannot say' : { affected: [] }) }); await deal(bad.repo); await finding(bad.repo, 'f_1', 'Lock-up differs'); val(await question(bad.repo, 'q_12', q12));
    const first = await bad.ai.responses('d1'); expect(!first.ok && first.error).toEqual({ kind: 'failed', message: 'The responses could not be looked at' }); expect(val(await bad.ai.responses('d1')).heard).toEqual(['q_12']); expect(bad.hearCalls.length).toBe(2);
    const off = setup(() => ({}), undefined, { hears: () => { throw Object.assign(new Error('offline'), { code: 'unreachable' }); } }); await deal(off.repo); await finding(off.repo, 'f_1', 'Lock-up differs'); val(await question(off.repo, 'q_12', q12));
    const down = await off.ai.responses('d1'); expect(!down.ok && down.error.kind).toBe('unreachable');
    // two asks at once on one deal: the second waits, and finds nothing left to look at
    const twice = setup(() => ({})); await deal(twice.repo); await finding(twice.repo, 'f_1', 'Lock-up differs'); val(await question(twice.repo, 'q_12', q12));
    const [a, b] = await Promise.all([twice.ai.responses('d1'), twice.ai.responses('d1')]); expect([val(a).heard, val(b).heard]).toEqual([['q_12'], []]); expect(twice.hearCalls.length).toBe(1);
  });
});

describe('checking everything again', () => {
  const start = async (more: Parameters<typeof setup>[2] = {}, say?: Parameters<typeof twelve>[0]) => {
    const s = setup(twelve(say), { d1: [FA, TS, IM, MODEL] }, { flags: LOCKUP_FLAG, checklist: () => TWELVE, ...more });
    await deal(s.repo);
    const first = val(await s.ai.firstPass('d1'));
    return { s, f1: first.written[0], n: s.calls.length };
  };

  it('the fast model goes over everything, the standard model confirms what it flags and checks a sample of what it passed', async () => {
    // on the second look the fast model doubts point 5; the standard model does not; in the sample the standard model finds the first point it was given has no document behind it
    const lowest = (c: Call) => Math.min(...itemsIn(c).map((it) => numOf(it.text)));
    const { s, f1, n } = await start({}, (k, c) => (c.model === 'fast' && k === 5 ? { result: 'more', need: 'something' } : c.model === 'standard' && s0.done && k !== 5 && k === lowest(c) ? { result: 'more', need: 'a document nobody has' } : undefined));
    expect(val(await s.ai.checked('d1'))).toMatchObject({ offerDeep: null }); expect(val(await s.ai.checked('d1')).at).not.toBeNull();                 // the first pass getting to the end was a check of everything
    s0.done = true; const r = val(await s.ai.checkAll({ dealId: 'd1' }));
    const after = s.calls.slice(n).map((c) => [c.model, itemsIn(c).map((it) => numOf(it.text)).join()]);
    // everything settled, by the fast model; what it flagged; then the sample: five of the eleven it passed (ten items and the finding), drawn by hash from the round's id, so every PC draws the same
    expect(after.slice(0, 2)).toEqual([['fast', '2,3,4,5,6,7,8,9,10,11,12'], ['standard', '5']]); expect(after.length).toBe(4); expect(after[2][0]).toBe('standard');
    const drawn = after[2][1].split(',').map(Number); expect(drawn).not.toContain(5); expect(after[3]).toEqual(['standard', String(Math.min(...drawn))]); expect(drawn.length + (s.verifyCalls.length - 1)).toBe(5);   // the item the sample disagrees with is searched for by the agent, whose documents are read once more
    expect(s.verifyCalls[0].model).toBe('fast'); expect(s.verifyCalls.slice(1).map((c) => c.model)).toEqual(drawn.length === 5 ? [] : ['standard']);   // the one finding: the fast model says it stands; if it was drawn, the standard model looks too
    expect(r).toMatchObject({ items: 11, findings: 1, toReassess: 0, newFindings: 0, sample: { size: 5, overturned: 1 }, offerDeep: false });           // one in five overturned is not more than one in five
    expect(val(await s.ai.gaps('d1'))).toEqual([{ title: `Point ${Math.min(...drawn)} of the finance documents is in order` }]);                       // where they disagree the standard model's answer stands
    expect(val(await s.ai.checked('d1'))).toEqual({ at: r.at, offerDeep: null, left: null }); expect((await findingData(s.repo, f1)).updated ?? false).toBe(false);
  });
  const s0 = { done: false };

  it('a finding the fast model doubts is marked only if the standard model agrees; the mark changes nothing else', async () => {
    const { s, f1 } = await start({ verify: (c) => ({ stands: false }) });
    const r = val(await s.ai.checkAll({ dealId: 'd1' })); expect(s.verifyCalls.map((c) => c.model)).toEqual(['fast', 'standard']); expect(r.toReassess).toBe(1);
    expect(await findingData(s.repo, f1)).toMatchObject({ updated: true, updatedWhy: 'Check of everything', title: 'Lock-up ratio differs between the credit agreement and the term sheet', status: 'open' });
    const calm = await start({ verify: (c) => ({ stands: c.model !== 'fast' }) }); const q = val(await calm.s.ai.checkAll({ dealId: 'd1' }));
    expect(calm.s.verifyCalls.map((c) => c.model)).toEqual(['fast', 'standard']); expect(q.toReassess).toBe(0); expect((await findingData(calm.s.repo, calm.f1)).updated ?? false).toBe(false);
  });

  it('a later explicit check renews the finding warning while keeping the same reason (#326)', async () => {
    const { s: { ai, repo }, f1: findingId } = await start({
      verify: () => ({ stands: false }),
    });
    const request = { dealId: 'd1' };
    expect(val(await ai.checkAll(request)).toReassess).toBe(1);
    const first = val(await repo.get('finding', findingId))!;
    expect(val(await ai.checkAll(request)).toReassess).toBe(1);
    const second = val(await repo.get('finding', findingId))!;
    expect(second.rev).toBeGreaterThan(first.rev);
    expect(second.envelope.data).toMatchObject({ updated: true, updatedWhy: 'Check of everything' });
  });

  it('pays both checks after a person resolves crossed finding versions (#326)', async () => {
    const shared = new Mem();
    const { s: { ai, repo }, f1: findingId } = await start({
      shared,
      verify: () => ({ stands: false }),
    });
    const finding = await findingData(repo, findingId);
    repo.peer.edit('finding', findingId, { ...finding, note: 'The covenant is still under review.' }, {
      by: 'peer', from: 'Another PC', at: clock(),
    });
    await repo.sync();
    const crossed = val(await repo.get('finding', findingId))!;
    expect(crossed.conflict?.length).toBeGreaterThan(0);
    for (let check = 0; check < 2; check++) val(await ai.checkAll({ dealId: 'd1' }));
    const entries = () => (shared.read('checks-local-d1.jsonl') ?? '').trim().split('\n')
      .map((line) => JSON.parse(line));
    const pending = entries().flatMap((line) => line.owed?.finding === findingId ? [line.owed.round] : []);
    expect(new Set(pending).size).toBe(2);
    val(await repo.transaction({ writes: [{
      kind: 'finding', id: findingId, data: finding, expectedRev: crossed.rev,
      resolves: crossed.conflict!.map((version) => version.id),
    }] }));
    expect(val(await ai.firstPass('d1')).marked).toContain(findingId);
    const paid = entries().flatMap((line) => line.paid?.finding === findingId ? [line.paid.round] : []);
    expect(paid).toEqual(pending);
    expect(await findingData(repo, findingId)).toMatchObject({ updated: true, markedRound: pending[1] });
  });

  it('when the sample overturns more than one in five, a check of everything by the standard model is offered; that check has no sample', async () => {
    const flag = { on: false };
    const two = (c: Call) => itemsIn(c).map((it) => numOf(it.text)).sort((a, b) => a - b).slice(0, 2);                                                  // the two lowest points in the sample's call
    const { s, n } = await start({}, (k, c) => (flag.on && c.model === 'standard' && two(c).includes(k) ? { result: 'more', need: 'a document nobody has' } : undefined));
    flag.on = true; const r = val(await s.ai.checkAll({ dealId: 'd1' }));
    expect(r.sample).toEqual({ size: 5, overturned: 2 }); expect(r.offerDeep).toBe(true); expect(val(await s.ai.checked('d1'))).toEqual({ at: r.at, offerDeep: { size: 5, overturned: 2 }, left: null });
    flag.on = false; const m = s.calls.length; const v = s.verifyCalls.length; const deep = val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(s.calls.slice(m).map((c) => [c.model, itemsIn(c).length]).reduce((n, [, k]) => n + (k as number), 0)).toBe(11); expect(s.calls.slice(m).every((c) => c.model === 'standard')).toBe(true);   // every item, each satisfied one from the documents it was settled on
    expect(s.verifyCalls.slice(v).map((c) => c.model)).toEqual(['standard']);
    expect(deep).toMatchObject({ sample: null, offerDeep: false }); expect(val(await s.ai.checked('d1'))).toEqual({ at: deep.at, offerDeep: null, left: null }); expect(val(await s.ai.gaps('d1'))).toEqual([]);
    expect(n).toBeGreaterThan(0);
  });

  it('a check held up because no one is signed in says so, not that the service is down', async () => {
    const out = await start({ timing: { lapse: 5000, retryFirst: 20, retryMax: 100, watch: 10, giveUp: 200, retryEvery: 60_000 }, now: () => Date.now() }); out.s.svc.script = () => { throw signedOut(); };
    const r = await out.s.ai.checkAll({ dealId: 'd1' }); expect(!r.ok && r.error).toEqual({
      kind: 'rejected', message: `Waiting for ${SERVICE} sign-in. The check resumes once someone signs in.`, reason: 'signedOut',
    });
    (out.s.ai as any).close();
  }, 20000);

  it('a check asked for by one document arriving does not count as everything checked; nor is there anything to check without documents', async () => {
    const { s } = await start(); const at = val(await s.ai.checked('d1')).at;
    s.recs.d1.push(doc(34, 'Lunch menu.pdf', { summary: 'Canteen menu.' })); val(await s.ai.firstPass('d1')); expect(val(await s.ai.checked('d1')).at).toBe(at);
    const bare = setup(twelve(), { d1: [] }, { checklist: () => TWELVE }); await deal(bare.repo); const r = await bare.ai.checkAll({ dealId: 'd1' }); expect(!r.ok && r.error).toEqual({ kind: 'rejected', message: 'No documents have been indexed for this deal yet' });
    expect(val(await bare.ai.checked('d1'))).toEqual({ at: null, offerDeep: null, left: null });
    // a model service that cannot be reached: the check is tried again for a while (two minutes in the product, short here); then the person is told it will carry on by itself, and it does once the service is back
    const down = await start({ timing: { lapse: 5000, retryFirst: 20, retryMax: 100, watch: 10, giveUp: 300, retryEvery: 50 }, now: () => Date.now() }); const was = down.s.svc.script; down.s.svc.script = () => { const e: any = new Error('ECONNREFUSED'); e.code = 'unreachable'; throw e; };
    const t0 = Date.now(); const d = await down.s.ai.checkAll({ dealId: 'd1' }); expect(!d.ok && d.error).toEqual({ kind: 'rejected', message: 'Intelligence can’t be reached. The check resumes once Intelligence is back.' }); expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
    expect(val(await down.s.ai.checked('d1')).checking).toMatchObject({ away: true });
    down.s.svc.script = was; const end = Date.now() + 5000; let told: unknown; while (Date.now() < end && !told) { await new Promise((r) => setTimeout(r, 50)); told = val(await down.s.ai.checked('d1')).ended; }
    expect(told).toMatchObject({ summary: { items: 11, unchecked: { items: 0, findings: 0 } } }); (down.s.ai as any).close();
  }, 20000);
});

describe('documents and runners together, on a real folder', () => {
  it('index, first pass, ask: every citation that comes back opens, and only what was read was sent or described', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const { nodeDocuments } = await import('../../src/backend/documents'); const { nodeFolder } = await import('../../src/backend/nodeFolder');
    const pdf = (text: string, pages: number) => { const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${pages} >>`];
      for (let i = 0; i < pages; i++) { const st = `BT /F1 12 Tf 72 720 Td (${text} ${i + 1}) Tj ET`; objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R >>`, `<< /Length ${st.length} >>\nstream\n${st}\nendstream`); }
      let out = '%PDF-1.4\n'; const at: number[] = []; objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; }); const x = out.length;
      return new TextEncoder().encode(out + `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`); };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dil-ai-')); const vdr = path.join(root, 'vdr'); fs.mkdirSync(path.join(vdr, '01 Finance'), { recursive: true }); fs.mkdirSync(path.join(vdr, '09 Misc'));
    fs.writeFileSync(path.join(vdr, '01 Finance', 'Credit Agreement.pdf'), pdf('facility', 20)); fs.writeFileSync(path.join(vdr, '01 Finance', 'Term sheet.pdf'), pdf('term sheet', 5)); fs.writeFileSync(path.join(vdr, '09 Misc', 'Lunch menu.pdf'), pdf('menu', 1));
    let asked: string[] = [];
    const svc = new StandInService((c) => {
      const call = c as Call;
      const d = (name: string) => new RegExp(`^(${LISTED_ID}): (?:.*/)?${name}`, 'm').exec(call.prompt)?.[1];
      if (call.prompt.startsWith('Describe the document')) { const name = /Describe the document (.*)\.\n/.exec(call.prompt)![1]; return JSON.stringify({ summary: `This is ${name}.`, keywords: ['lock-up'] }); }
      if (isAgentAsk(call)) {   // the agent reads the agreement and the term sheet, and cites both for each item
        if (/This is turn 1 of/.test(call.prompt)) {
          // a later turn does not list them again
          asked = ['b1', 's1'].filter((id) => new RegExp(`^${id}: `, 'm').test(call.prompt));
          return JSON.stringify({ tool: 'read', docs: ['vdr/01 Finance/Credit Agreement.pdf', 'vdr/01 Finance/Term sheet.pdf'] });
        }
        const quote = 'As the item requires.';
        const where = [
          { doc: d('Credit Agreement.pdf'), page: 14, quote },
          { doc: d('Term sheet.pdf'), page: 3, quote },
        ];
        // only the items it was asked about: a gap the standard model sends back to it is searched for alone
        // the lock-up item is flagged for the standard model to settle; the other passes, and is sampled (all are)
        return JSON.stringify({ items: asked.map((id) => ({ id, result: id === 'b1' ? 'finding' : 'ok', where })) });
      }
      if (itemsIn(call).length) return JSON.stringify({ items: itemsIn(call).map((it) => (/lock-up/.test(it.text) ? { id: it.tag, result: 'finding', title: 'Lock-up differs', workstream: 'Legal', body: ['One says 1.25x. [1] The other 1.30x. [2]'], next: 'Ask counsel.', sources: [{ doc: d('Credit Agreement.pdf'), page: 14 }, { doc: d('Term sheet.pdf'), page: 3 }] } : { id: it.tag, result: 'more', need: 'model audit report' })) });
      if (isTurn(call) && isFirstTurn(call)) return JSON.stringify(searchFor('lock-up'));
      return JSON.stringify({ text: 'It is 1.25x in the agreement. [1]', sources: [{ doc: d('Credit Agreement.pdf'), page: 14 }] });
    });
    const shared = nodeFolder(path.join(root, 'shared')), local = nodeFolder(path.join(root, 'local')); const keeper = new StoreKeeper(svc, local, { recheckMs: 0 }); const repo = memRepo(); await deal(repo);
    const passes: Promise<unknown>[] = []; let ai: ReturnType<typeof nodeAi>;
    const docs = nodeDocuments({ shared, local, sharedPath: path.join(root, 'shared'), installId: 'office', keeper, folders: async () => [vdr], onIndexed: (d) => { passes.push(ai.firstPass(d)); } });
    ai = nodeAi({
      service: svc,
      docs: {
        attachedRoom: () => 'Attachments',
        records: docs.records,
        wanted: docs.wanted,
        describe: docs.describe,
        undescribed: docs.undescribed,
      },
      keeper,
      repo,
      shared,
      installId: 'office',
      checklist: () => ({
        broad: [{ id: 'b1', text: 'The lock-up ratio is the same in the credit agreement and the term sheet' }],
        product: [],
        sector: [{ id: 's1', text: 'The model has been audited' }],
      }),
    });
    val(await docs.index('d1', [{ path: vdr, label: 'VDR', files: 0, size: '', indexed: 0, reviewed: 0 }])); await docs.settled('d1'); await Promise.all(passes);
    // indexing counted the words, page numbers included (#1147); only what was read was described: the menu is
    // not read: the follow-up search lists items in plain lines, so no number matches its page number (#1162)
    const pageNumbers = (n: number) => Array.from({ length: n }, (_, i) => String(i + 1)).sort();
    expect(docs.records('d1').map((r) => [r.rel, r.pages, r.words, r.summary])).toEqual([
      ['01 Finance/Credit Agreement.pdf', 20, ['facility', ...pageNumbers(20)], 'This is Credit Agreement.pdf.'],
      ['01 Finance/Term sheet.pdf', 5, ['sheet', 'term', ...pageNumbers(5)], 'This is Term sheet.pdf.'],
      ['09 Misc/Lunch menu.pdf', 1, ['1', 'menu'], undefined],
    ]);
    expect(svc.uploads).toBe(2);   // and only those two were ever sent
    const found = val(await repo.list('finding', 'd1')).map((l) => l.envelope.data as { title: string; sources: { doc: string; docId: string; loc: string }[] }); expect(found.map((f) => f.title)).toEqual(['Lock-up differs']);
    const a = val(await ai.answer({ dealId: 'd1', message: 'What is the lock-up?', history: [], model: 'standard' })); expect(a.sources.length).toBe(1);
    for (const src of [...found[0].sources, ...a.sources]) expect(val(await docs.page('d1', { doc: src.doc, docId: src.docId }, src.loc))).toMatchObject({ kind: 'pdf', page: Number(src.loc.slice(3)) });
    expect(val(await ai.gaps('d1'))).toEqual([{ title: 'The model has been audited' }]);
    expect(fs.readdirSync(path.join(root, 'shared')).filter((n) => n.startsWith('checks-'))).toEqual(['checks-office-d1.jsonl']);                       // beside the deal's other shared files, and a second window on the same folder reads it
    expect(
      val(
        await nodeAi({
          service: svc,
          docs: { attachedRoom: () => 'Attachments', records: docs.records, wanted: docs.wanted },
          keeper,
          repo,
          shared,
          installId: 'home',
        }).gaps('d1'),
      ),
    ).toEqual([{ title: 'The model has been audited' }]);
    await ai.described('d1');
    // two documents read, two descriptions, once each
    expect(svc.calls.filter((c) => c.prompt.startsWith('Describe')).length).toBe(2);
    expect(svc.calls.filter(isCoreAsk).length).toBe(0);                                                                        // and no model is asked which are core
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('documents by their permanent id (#1162)', () => {
  /** a reply citing each document the call lists, by the id the listing gives it */
  const citeAll = (c: Call) =>
    ({
      text: listedIds(c)
        .map((_id, i) => `Found. [${i + 1}]`)
        .join(' '),
      sources: listedIds(c).map((doc) => ({ doc, page: 1 })),
    });
  const draftOf = (s: ReturnType<typeof setup>, questionText: string) =>
    s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText });

  it('a check lists each document by its docId, with no D label anywhere', async () => {
    const s = setup(usual, undefined, { flags: USUAL_FLAGS, checklist: () => LIST });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    expect(listedIds(s.calls[0])).toContain(FA.docId);
    expect(`${s.calls[0].system}\n${s.calls[0].prompt}`).not.toMatch(/\bD\d+\b/);
  });

  it('a reply citing a docId and a page resolves to that document', async () => {
    const s = setup(() => ({ status: 'found', text: 'It is 1.25x. [1]', sources: [{ doc: FA.docId, page: 3 }] }),
      { d1: [FA] }, { library: [] });
    const r = val(await draftOf(s, 'What is the lock-up ratio?'));
    expect(r.sources).toEqual([{ doc: 'Credit Agreement.pdf', loc: 'p. 3', docId: FA.docId }]);
  });

  it.each([['an id it was not given', SIDE.docId], ['its own id upper-cased', FA.docId.toUpperCase()],
    ['a bare file name', 'Credit Agreement.pdf']])(
    'a reply citing %s is asked again, and the next reply is taken', async (_label, wrong) => {
    const cite = (n: number) => [{ doc: n === 1 ? wrong : FA.docId, page: 3 }];
    const s = setup((_c, n) => ({ status: 'found', text: 'It is 1.25x. [1]', sources: cite(n) }), { d1: [FA, SIDE] },
      { library: [], agent: agentFinds({ d1: [FA, SIDE] }, [[FA]]) });
    const r = val(await draftOf(s, 'What is the lock-up ratio?'));
    expect(s.calls.length).toBe(2);
    expectAskedAgainNaming(s.calls[0].prompt, s.calls[1].prompt, wrong);
    expect(r.sources.map((x) => x.docId)).toEqual([FA.docId]);
  });

  it('a page of the chat\u2019s document search may repeat an id its own prompt carries (#1665)', async () => {
    const revenue = qid(3);
    const fell = { n: 3, status: 'answered', text: 'How did revenue move?', response: 'It fell.' };
    const turn = (_c: Call, n: number) => {
      if (n === 1) return searchFor('revenue move', 'qa');
      return n === 2 ? searchFor(`lock-up ratio ${revenue}`) : { text: 'Done.', sources: [] };
    };
    const page = () => ({ text: `It answers ${revenue}. [1]`, sources: [{ doc: FA.docId, page: 3 }] });
    const s = setup(page, { d1: [FA] }, { turn, library: [] });
    await deal(s.repo);
    val(await question(s.repo, revenue, fell));
    val(await s.ai.answer(ask('How did revenue move?')));
    expect(s.calls.filter((c) => c.prompt.includes('Documents:')).length).toBe(1);
  });

  it('a chat document-search page naming a record id it was not given is asked again (#1665)', async () => {
    const finding = 'f_01HZX3K9Q4V7M2B5N8C1D6E0FG';
    const cite = (c: Call) => [{ doc: FA.docId, page: 3, quote: c.prompt.slice(0, 1) }];
    const said = (n: number) => (n === 1 ? `See ${finding}. [1]` : 'It is 1.25x. [1]');
    const reply = (c: Call, n: number) => ({ text: said(n), sources: cite(c) });
    const s = searching(reply, 'lock-up ratio', { d1: [FA] }, { library: [] });
    val(await s.ai.answer(ask('What is the lock-up ratio?')));
    const reads = s.calls.filter((c) => c.prompt.includes('Documents:'));
    expect(reads.length).toBe(2);
    expectAskedAgainNaming(reads[0].prompt, reads[1].prompt, finding);
  });

  it('a chat answer citing a document by its bare file name is asked again, and the next reply is taken', async () => {
    const cite = (n: number) => [{ doc: n === 1 ? 'Credit Agreement.pdf' : FA.docId, page: 3 }];
    const s = setup(citeAll, { d1: [FA] }, {
      turn: (_c, n) => (n === 1 ? searchFor('lock-up ratio') : { text: 'It is 1.25x. [1]', sources: cite(n - 1) }) });
    const r = val(await s.ai.answer(ask('What is the lock-up ratio?')));
    expect(s.turns.length).toBe(3);
    expectAskedAgainNaming(s.turns[1].prompt, s.turns[2].prompt, 'Credit Agreement.pdf');
    expect(r.sources.map((x) => x.docId)).toEqual([FA.docId]);
  });

  it('a later question of a kept conversation may cite a document an earlier one opened, by the same id', async () => {
    const turn = (c: Call, n: number) => n === 1
      ? searchFor('side letter step-in')
      : c.prompt.includes('Question: And the tenor?')
        ? { text: 'The side letter says so. [1]', sources: [{ doc: SIDE.docId, page: 2 }] }
        : { text: 'Step-in is allowed.', sources: [] };
    const s = setup(citeAll, undefined, { talks: true, turn });
    const one = val(await s.ai.answer(ask('What does the side letter say about step-in?')));
    expect(one.thread!.opened).toContainEqual({ dealId: 'd1', docId: SIDE.docId });
    expect(s.turns[1].prompt).toContain(`${SIDE.docId} p. 1`);
    const later = { history: [{ role: 'me' as const, text: 'Step-in?' }], thread: one.thread };
    const two = val(await s.ai.answer(ask('And the tenor?', later)));
    expect(two.sources.map((x) => x.docId)).toEqual([SIDE.docId]);
    expect(two.thread!.opened.slice(0, one.thread!.opened.length)).toEqual(one.thread!.opened);
  });

  it('on Home a document keeps the id it was first shown by when a second deal joins the conversation', async () => {
    const id = `d1/${SIDE.docId}`;
    const turn = (c: Call, n: number) => n === 1
      ? searchFor('side letter step-in')
      : c.prompt.includes('Question: And the tenor?')
        ? { text: 'The side letter says so. [1]', sources: [{ doc: id, page: 2 }] }
        : { text: 'Step-in is allowed.', sources: [] };
    const s = setup(citeAll, undefined, { talks: true, turn });
    const home = (message: string, dealIds: string[], extra: object = {}) =>
      ask(message, { dealId: undefined, dealIds, ...extra });
    const one = val(await s.ai.answer(home('What does the side letter say about step-in?', ['d1'])));
    expect(s.turns[1].prompt).toContain(`${id} p. 1`);
    const later = { history: [{ role: 'me' as const, text: 'Step-in?' }], thread: one.thread };
    const two = val(await s.ai.answer(home('And the tenor?', ['d1', 'd2'], later)));
    expect(two.sources.map((x) => x.docId)).toEqual([SIDE.docId]);
  });

  it('a chat reply citing a document it never opened is asked again', async () => {
    const turn = (_c: Call, n: number) => n === 1 ? searchFor('lock-up ratio') : {
      text: 'It is 1.25x. [1]',
      sources: [{ doc: n === 2 ? OTHER.docId : FA.docId, page: 2 }],
    };
    const s = setup(citeAll, undefined, { turn });
    const r = val(await s.ai.answer(ask('What is the lock-up ratio?')));
    expect(s.turns).toHaveLength(3);
    expect(r.sources.map((x) => x.docId)).toEqual([FA.docId]);
  });

  it('two files with the same content are listed once', async () => {
    const copy = { ...FA, rel: 'Copies/Credit Agreement.pdf' };
    const s = setup(citeAll, { d1: [FA, copy] }, { library: [] });
    val(await draftOf(s, 'What is the lock-up ratio in the credit agreement?'));
    expect(listedIds(s.calls[0])).toEqual([FA.docId]);
  });

  it('the same file in two deals is shown by two ids across deals, and each citation keeps its own deal', async () => {
    const turn = (_c: Call, n: number) => n === 1
      ? searchFor('lock-up ratio in the credit agreement')
      : { text: 'Done.', sources: [] };
    const s = setup(citeAll, { d1: [FA], d2: [FA] }, { library: [], turn });
    await deal(s.repo, 'd1');
    await deal(s.repo, 'd2', 'Project Wingtip');
    val(
      await s.ai.answer({
        message: 'What is the lock-up ratio in the credit agreement?',
        history: [],
        model: 'standard',
      }),
    );
    expect(listedIds(s.calls[0])).toEqual([`d1/${FA.docId}`, `d2/${FA.docId}`]);
    expect(s.turns[1].prompt).toContain(`\nd1/${FA.docId} p. 1\nd2/${FA.docId} p. 1\nEND DOCUMENT TEXT `);
  });

  it('a quoted "D2 road" or "R1.2 billion" passes through as written', async () => {
    const said = 'The D2 road is paid for out of the R1.2 billion facility. [1]';
    const s = setup(
      () => ({ status: 'found', text: said, sources: [{ doc: FA.docId, page: 3, quote: 'the D2 road' }] }),
      { d1: [FA] },
      { library: [] },
    );
    const r = val(await draftOf(s, 'Who pays for the road under the credit agreement?'));
    expect(r.text).toBe(said);
    expect(r.sources[0].quote).toBe('the D2 road');
  });
});

describe('text the model writes is kept as given, edge spaces and tabs included', () => {
  it('a reassessment keeps its paragraphs as written', async () => {
    const written = [' The draft still has 1.25x. [1]', '\tThe term sheet has 1.30x. [2]'];
    const s = setup((c) => ({ body: written, sources: [{ doc: tag(c, FA), page: 14 }, { doc: tag(c, TS), page: 3 }] }));
    await deal(s.repo);
    const sources = [{ doc: FA.name, loc: 'p. 14', docId: FA.docId }, { doc: TS.name, loc: 'p. 3', docId: TS.docId }];
    await finding(s.repo, 'f_1', 'Lock-up differs', { sources });
    expect(val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' })).body).toEqual(written);
  });

  it('the catch-up brief keeps its paragraphs as written', async () => {
    const briefOrSearch = (c: Call) => (c.prompt.includes('These are the open findings on a deal')
      ? { paragraphs: [' The lock-up mismatch matters most.', '\tNothing else is open.'] }
      : { text: 'Done.', sources: [] });
    const catchUp = (_c: Call, n: number) => (n === 1 ? { tool: 'brief' } : { text: 'Done.', sources: [] });
    const s = setup(briefOrSearch, { d1: [FA] }, { turn: catchUp });
    await deal(s.repo);
    await finding(s.repo, 'f_1', 'Lock-up ratio differs from the term sheet');
    val(await s.ai.answer(ask('Catch me up on the deal')));
    const brief = ' The lock-up mismatch matters most.\n\tNothing else is open.';
    expect(s.turns[1].prompt).toContain(`\n${brief}\nEND DOCUMENT TEXT `);
  });

  it('a merged answer keeps its edges', async () => {
    const s = setup((c) => (c.prompt.includes('Two people answered it differently') ? { text: ' One answer.\t' } : {}));
    const merged = val(await s.ai.merge!({ dealId: 'd1', question: 'Q?', app: 'A', log: 'B' }));
    expect(merged).toEqual({ text: ' One answer.\t' });
  });

  it('a finding raised in a check keeps its title as written', async () => {
    const edged = (c: Call) => ({ ...LOCKUP(c), title: ' Lock-up ratio differs\t' });
    const s = setup((c) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...edged(c) })) }),
      { d1: [FA, TS] }, {
        checklist: () => ({ broad: [LIST.broad[0]], product: [], sector: [] }),
        });
    await deal(s.repo);
    const r = val(await s.ai.firstPass('d1'));
    expect((await findingData(s.repo, r.written[0])).title).toBe(' Lock-up ratio differs\t');
  });
});

describe('a read of the checks that throws', () => {
  it.each(['gaps', 'progress', 'checklist', 'checked'] as const)('%s fails with the thrown text', async (name) => {
    const shared = new Mem();
    const made = setup(usual, undefined, { shared, repo: memRepo(clock) });
    shared.list = () => { throw new Error('boom'); };
    const result = await made.ai[name]!('d1');
    const message = 'The checklist results could not be read: boom';
    expect(!result.ok && result.error).toEqual({ kind: 'failed', message });
  });
});
