import { withEvidenceDocs } from './evidenceDocsKit';
import { expectOk } from '../expectOk';
import type { Result } from '../../src/domain/result';
import path from 'node:path';
import { vi } from 'vitest';
import { nodeAi, type AiDocs, type AiOptions, type Checklist } from '../../src/backend/ai';
import { control } from '../../src/control';
import type { UsageRun as UsageEntry } from '../../src/ports/usage';
import type { DocRecord } from '../../src/backend/documents';
import { CitationModel as StandInService } from './citationModel';
import { StoreKeeper, fromStoreName } from '../../src/backend/storeKeeper';
import type { WordIndex } from '../../src/backend/wordIndex';
import { Finding } from '../../src/domain/model';
import type { Repository } from '../../src/ports';
import { Mem, memRepo, type MemRepo } from '../adapters/memRepo';
import { paths as roomPaths } from './fixtures/relecloudRoom';
import { agentReads, isAgentAsk, itemsIn, LISTED_ID, OK, type Flags } from './reviewKit';

const describing = vi.hoisted(() => ({
  tries: 3, rest: 60_000, atOnce: 4, modelAtOnce: 4, heard: 50, arrivals: 100,
  builtInSynonyms: true,
  riskWords: 200, summaryWords: 170, riskTitleWords: 12, whyWords: 20, historyTurns: 6,
}));
export { describing };
const sizing = vi.hoisted(() => ({ workstreamReplyTokens: 16, briefCacheMax: 100, briefCacheKept: 50 }));
export { sizing };
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = {
    ...actual.control.limits,
    get workstreamReplyTokens() { return sizing.workstreamReplyTokens; },
    get briefCacheMax() { return sizing.briefCacheMax; },
    get briefCacheKept() { return sizing.briefCacheKept; },
    get describeTries() { return describing.tries; },
    get describeAtOnce() { return describing.atOnce; },
    get modelAtOnce() { return describing.modelAtOnce; },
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
  const search = {
    ...actual.control.search,
    meaningSearch: false,
    get builtInSynonyms() {
      return describing.builtInSynonyms;
    },
  };
  return { ...actual, control: { ...actual.control, limits, timings, memo, search } };
});

export const doc = (number: number, name: string, extra: Partial<DocRecord> = {}): DocRecord => ({
  docId: `doc_${String(number).padStart(24, '0')}`,
  hash: 'h',
  name,
  folder: 'vdr',
  rel: name,
  size: 1,
  ...(/\.xlsx$/.test(name) ? {} : { pages: 40 }),
  ...extra,
});
export const FA = doc(1, 'Credit Agreement.pdf', {
  summary: 'Senior credit agreement between the borrower and the lenders.',
  keywords: ['lock-up', 'distribution', 'covenant'],
});
export const TS = doc(2, 'Term sheet (signed).pdf', {
  pages: 12, summary: 'Signed term sheet.', keywords: ['lock-up', 'margin'],
});
export const IM = doc(3, 'Information memorandum.pdf', {
  summary: 'Overview of the project.', keywords: ['capacity', 'sponsor'],
});
export const MODEL = doc(4, 'Model v12.xlsx', { summary: 'Base case model.', keywords: ['dscr', 'debt'] });
export const SIDE = doc(5, 'Side letter.pdf', {
  pages: 4, summary: 'Side letter on step-in rights.', keywords: ['step-in'],
});
export const MINUTES = doc(6, 'Board minutes March.pdf', {
  pages: 6, summary: 'Board minutes approving the hedging strategy.', keywords: ['hedging', 'swap'],
});
export const OTHER = doc(7, 'Wingtip credit agreement.pdf', {
  summary: 'Credit agreement for another deal.', keywords: ['lock-up'],
});
export type Call = {
  model: string;
  system?: string;
  prompt: string;
  files: { id: string; name: string; text: string }[];
};

export const sentNames = (c: Call) => c.files.map((f) => fromStoreName(f.name)!.name).sort();
/** the documents a read lists, by path, in the order it gives them */
export const readOrder = (c: Call) =>
  [...c.prompt.matchAll(new RegExp(`^${LISTED_ID}: (.+?)(?: \\(\\d+ pages\\))?$`, 'gm'))].map((m) => m[1]);
let ticks = 0;
export const clock = () => new Date(Date.UTC(2026, 10, 10, 9, 0, 0, ticks++)).toISOString();

const isFixAsk = (c: { prompt: string }) => c.prompt.includes('It cannot be read as written');
const isAffectsAsk = (c: { prompt: string }) => c.prompt.includes('Which of them could the new documents change?');
const isVerifyAsk = (call: Call) =>
  call.prompt.includes('does it still stand as written?') || call.prompt.includes('does it stay closed?');
const isDescribeAsk = (call: Call) => call.prompt.startsWith('Describe the document ');
const isHearAsk = (call: Call) => call.prompt.includes('Which findings could a response change?');
/** A turn of the main chat session, as opposed to a call that reads documents. */
export const isTurn = (call: { system?: string }) => !!call.system?.includes('You work in turns');

/** The main session gives the scripted answer without the search helper's `need` field. */
function asAnswer(reply: unknown) {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return reply;
  const { need: _need, ...answer } = reply as Record<string, unknown>;
  return answer;
}

/**
 * Each kind of model call is recorded separately and can be given a scripted reply.
 * With `describes`, document descriptions are kept. With `describes: 'here'`, failed attempts are only
 * counted locally. With `talks`, the service keeps conversations. `usage` records what each run reports.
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
  relate?: boolean;
  describes?: boolean | 'here';
  describe?: Reply;
  wordIndex?: WordIndex;
  changes?: AiDocs['changes'];
  notes?: AiDocs['notes'];
  deckComments?: AiDocs['deckComments'];
  pageText?: AiDocs['pageText'];
  wanted?: AiDocs['wanted'];
  talks?: boolean;
};
/** The AI under test on the stand-in ports: its repository, the traces it announces, and a counter for new ids. */
function nodeAiFor({ svc, docs, keeper, usage, options }: {
  svc: StandInService;
  docs: AiDocs;
  keeper: StoreKeeper;
  usage: UsageEntry[];
  options: Record<string, unknown>;
}) {
  const repo = (options.repo as MemRepo | undefined) ?? memRepo(clock);
  const trace: { dealId: string; reason: string; docs: string[] }[] = [];
  const announced: string[] = [];
  let nextId = 0;
  const ai = nodeAi({
    service: svc,
    docs,
    keeper,
    trace: (e) => trace.push(e),
    announce: (_k, id) => announced.push(id),
    usage: (e) => usage.push(e),
    clock,
    newId: () => `01HZZZZZZZZZZZZZZZZ${String(nextId++).padStart(7, '0')}`,
    retry: { sleep: async () => {} },
    ...options,
    repo,
  });
  return { ai, repo, trace, announced };
}

function docsFor(
  recs: Record<string, DocRecord[]>,
  { describes, relate, wordIndex, changes, notes, deckComments, pageText, wanted, clock: now }: SetupMore,
): AiDocs {
  const docs: AiDocs = withEvidenceDocs({
    ...(wordIndex ? { wordIndex } : {}),
    ...(changes ? { changes } : {}),
    ...(notes ? { notes } : {}),
    ...(deckComments ? { deckComments } : {}),
    attachedRoom: () => 'Attachments',
    records: (d) => recs[d] ?? [],
    wanted: wanted ?? (async (d, ids) =>
      (recs[d] ?? [])
        .filter((r) => ids.includes(r.docId))
        .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) }))),
  });
  if (pageText) docs.pageText = pageText;

  if (describes) {
    docs.describe = (dealId, id, description) => {
      recs[dealId] = recs[dealId].map((record) => {
        if (record.docId !== id || record.summary !== undefined) return record;
        const { undescribed: _unused, ...rest } = record;
        return { ...rest, ...description };
      });
    };
  }
  if (relate) {
    docs.relate = (dealId, id, relations, relationRound) => {
      recs[dealId] = recs[dealId].map((record) => {
        if (record.docId !== id) return record;
        const { relationAttempt: _attempt, ...rest } = record;
        return { ...rest, relations, relationRound };
      });
    };
    docs.unrelated = (dealId, id) => {
      recs[dealId] = recs[dealId].map((record) => record.docId !== id ? record : {
        ...record,
        relationAttempt: {
          tries: Math.max(record.relationAttempt?.tries ?? 0,
            Math.min(control.limits.describeTries, (record.relationAttempt?.tries ?? 0) + 1)),
          at: (now ?? clock)(),
        },
      });
    };
  }
  // With 'here', the AI has nowhere shared to record failed attempts.
  if (describes === true) {
    docs.undescribed = (dealId, id) => {
      recs[dealId] = recs[dealId].map((record) => record.docId === id && record.summary === undefined
        ? { ...record, undescribed: { tries: (record.undescribed?.tries ?? 0) + 1, at: (now ?? clock)() } }
        : record);
    };
  }
  return docs;
}

type Route = { matches: (call: Call) => boolean; calls: Call[]; reply: Reply };

function recordReply(call: Call, routes: Route[], calls: Call[], script: Reply): unknown {
  const route = routes.find(({ matches }) => matches(call));
  const recorded = route?.calls ?? calls;
  recorded.push(call);
  return (route?.reply ?? script)(call, recorded.length);
}

export function setup(
  script: Reply,
  recs: Record<string, DocRecord[]> = { d1: [FA, TS, IM, MODEL, SIDE, MINUTES], d2: [OTHER] },
  more: SetupMore = {},
) {
  const calls: Call[] = [];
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
    relate,
    describe = (c: Call) => ({
      summary: `This is ${/Describe the document (.*)\.\n/.exec(c.prompt)![1]}.`,
      keywords: ['described'],
    }),
    wordIndex,
    changes,
    notes,
    deckComments,
    pageText,
    talks = false,
    ...options
  } = more;
  const routes = [
    { matches: isAgentAsk, calls: agentCalls, reply: agent },
    { matches: isFixAsk, calls: fixCalls, reply: fix },
    { matches: isDescribeAsk, calls: describeCalls, reply: describe },
    { matches: isHearAsk, calls: hearCalls, reply: hears },
    { matches: isAffectsAsk, calls: affectCalls, reply: affects },
    { matches: isVerifyAsk, calls: verifyCalls, reply: verify },
    { matches: isTurn, calls: turns, reply: turn ?? ((call) => asAnswer(script(call, calls.length + 1))) },
  ];
  const svc = new StandInService((c) => {
    const r = recordReply(c as Call, routes, calls, script);
    return typeof r === 'string' ? r : JSON.stringify(r);
  });
  // Most tests use a service that keeps no conversations.
  if (!talks) (svc as { converse?: unknown }).converse = undefined;
  const keeper = new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock });
  const docs = docsFor(recs, {
    describes, relate, wordIndex, changes, notes, deckComments, pageText, wanted: more.wanted, clock: more.clock,
  });
  const { ai, repo, trace, announced } = nodeAiFor({ svc, docs, keeper, usage, options });
  return {
    ai, svc, calls, turns, agentCalls, fixCalls, affectCalls, verifyCalls, hearCalls, describeCalls,
    usage, repo, trace, announced, recs,
  };
}
export const isFirstTurn = (c: Call) => /^This is turn 1 of at most /m.test(c.prompt);
export const searchFor = (query: string, what = 'documents') => ({ tool: 'search', what, query });

/** A stand-in that asks for one document search before giving its scripted answer. */
export function searching(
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

export function val<T>(result: Result<T>): T {
  expectOk(result);
  return result.value;
}

export const ask = (message: string, extra: object = {}) =>
  ({ dealId: 'd1', message, history: [], model: 'thorough', ...extra });

export async function deal(repo: Repository, id = 'd1', name = 'Project Proseware') {
  val(await repo.transaction({
    writes: [{ kind: 'deal', id, data: { id, name }, expectedRev: null }],
    index: { dealId: '_', add: [{ kind: 'deal', id }] },
  }));
}

export { finding } from './findingFixture';

export const lockUpFindingTitle = 'Lock-up ratio differs from the term sheet';

export const spendCapMessage = 'Spend limit reached. Resets at 00:00 UTC.';

export const spendCap = (status?: number) =>
  Object.assign(new Error(spendCapMessage), { code: 'unreachable', reason: 'quota', status });

export function searchRoomFiller(count: number): DocRecord[] {
  const searchTerms = /permit|expiry|ELT|equipment|lease|transfer|export|license|terms|PPA|power|purchase/i;
  return roomPaths.filter((path) => !searchTerms.test(path)).slice(0, count)
    .map((rel, i) => doc(100 + i, path.basename(rel), { rel }));
}

/** A document as indexing leaves it, with words and without a summary. */
export function bare(record: DocRecord, ...words: string[]): DocRecord {
  const { summary: _summary, keywords: _keywords, ...rest } = record;
  return { ...rest, words };
}

export const BARE = () => ({
  d1: [
    bare(FA, 'lender', 'borrower', 'lock-up'),
    bare(TS, 'margin', 'tenor'),
    bare(IM, 'project', 'sponsor'),
    bare(MODEL, 'dscr', 'debt'),
    bare(SIDE, 'step-in', 'lender'),
    bare(MINUTES, 'hedging', 'board'),
  ],
});

/** the id a prompt gave a document, 'doc_?' for one it did not list */
export const tag = (c: Call, d: DocRecord) => {
  const name = d.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^(${LISTED_ID}): (?:.*/)?${name}`, 'm').exec(c.prompt)?.[1] ?? 'doc_?';
};
/** the stand-in fast agent flags these items (by id) as findings, or gaps, so the standard model settles them */
export const flagIds = (ids: string[], kind: 'finding' | 'gap' = 'finding'): Flags =>
  (it) => (ids.includes(it.id) ? kind : undefined);
export const fixtureQuote = 'Words from the document.';
/** Supply a quote when a fixture tests the citation's place or surrounding workflow. */
export const quoted = <T extends object>(place: T) => ({ ...place, quote: fixtureQuote });
export const LOCKUP = (c: Call) => ({
  result: 'finding',
  title: 'Lock-up ratio differs between the credit agreement and the term sheet',
  workstream: 'Legal',
  body: ['The draft sets it at 1.25x. [^1]', 'The term sheet has 1.30x. [^2]'],
  next: 'Confirm with counsel which was agreed.',
  sources: [quoted({ doc: tag(c, FA), page: 14 }), quoted({ doc: tag(c, TS), page: 3 })],
});

export const TWELVE: Checklist = {
  broad: Array.from({ length: 12 }, (_, i) => ({
    id: `i${i + 1}`,
    text: i === 0
      ? 'The lock-up ratio is the same in the credit agreement and the term sheet'
      : `Point ${i + 1} of the finance documents is in order`,
  })),
  product: [],
  sector: [],
};
/** the fast agent flags item 1, the lock-up item, so that the standard model raises its finding; the rest pass */
export const LOCKUP_FLAG = flagIds(['i1']);
export const numOf = (text: string) => (/lock-up/.test(text) ? 1 : +/Point (\d+)/.exec(text)![1]);
/** A first pass raises the lock-up finding on item 1 and satisfies the rest. `say` overrides individual replies. */
export const twelve = (say: (n: number, c: Call) => object | undefined = () => undefined) => (c: Call) => ({
  items: itemsIn(c).map((it) => ({
    id: it.tag,
    ...(say(numOf(it.text), c) ?? (numOf(it.text) === 1 ? LOCKUP(c) : OK(c))),
  })),
});

export const longFindingDetail = 'It is set at 1.25x. '.repeat(2_000);
export const fittingFindingBody = ['The draft sets it at 1.25x. [^1]'];
export const lockupChecklist: Checklist = {
  broad: [{ id: 'x1', text: 'The lock-up ratio is agreed' }],
  product: [],
  sector: [],
};

export const findingsWith = (call: Call, body: string[]) => ({
  items: itemsIn(call).map((item) => ({
    id: item.tag,
    result: 'finding',
    title: 'The lock-up ratio is open',
    workstream: 'Legal',
    body,
    next: '',
    sources: [{ doc: tag(call, FA), page: 14 }],
  })),
});

export const storedFindings = async (repo: Repository) =>
  val(await repo.list('finding', 'd1')).map((line) => Finding.parse({
    ...(line.envelope.data as object),
    rev: line.rev,
    // The fixture's short deal ID is replaced with one the schema accepts.
    dealId: 'd_01HZZZZZZZZZZZZZZZZ0000000',
  }));
