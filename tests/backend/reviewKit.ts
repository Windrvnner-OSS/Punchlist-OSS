import type { ReplySchema } from '../../src/backend/replySchema';
import { callLog, wrapService } from '../../src/backend/callLog';
// The stand-ins for the review-*.test.ts files: the same ones ai.test.ts uses, cut down.
import { withEvidenceDocs } from './evidenceDocsKit';
import { expectOk } from '../expectOk';
import type { Result } from '../../src/domain/result';
import { quotedCell, quotedPage } from './citedReplyKit';
import { expect } from 'vitest';
import { escaped } from './fence';
import { nodeAi, type AiDocs, type AiOptions } from '../../src/backend/ai';
import type { UsageRun as UsageEntry } from '../../src/ports/usage';
import { CitationModel as StandInService } from './citationModel';
import { StoreKeeper, fromStoreName } from '../../src/backend/storeKeeper';
import { memRepo, Mem } from '../adapters/memRepo';
import type { Repository } from '../../src/ports';
import type { DocRecord } from '../../src/backend/documents';
import { roomPath } from '../../src/backend/roomPath';
import { ID_ON_MARKERS } from '../../src/backend/documentData';

export { Mem };
/** Seed settled checklist items so a deep check starts with their recorded evidence. */
export function seedCheckBaseline<Item extends { id: string; text: string }>(
  shared: Mem, items: Item[], sourcesFor: (item: Item) => DocRecord[],
) {
  const rows = items.map((item, index) => ({
    v: 1, at: '2026-01-01T00:00:00Z', n: index + 1, pc: 'pc',
    item: item.id, text: item.text, result: 'ok',
    where: sourcesFor(item).map((record) => ({ docId: record.docId, loc: 'p. 1' })),
  }));
  shared.write('checks-pc-d1.jsonl', rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

/** A disk that fills part way through a write: `tear` keeps that many characters of the next append, then throws. */
export class Tearing extends Mem {
  tear: number | null = null;
  refuseWrites = false;
  size(n: string) {
    const text = this.files.get(n);
    return text == null ? -1 : Buffer.byteLength(text);
  }
  append(n: string, t: string) {
    if (this.tear === null) return super.append(n, t);
    super.append(n, t.slice(0, this.tear));
    this.tear = null;
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  }
  write(n: string, t: string) {
    if (this.refuseWrites) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    super.write(n, t);
  }
}
export const doc = (n: number, name: string, extra: Partial<DocRecord> = {}): DocRecord => ({ docId: `doc_${String(n).padStart(24, '0')}`, hash: 'h', name, folder: 'vdr', rel: name, size: 1, ...(/\.xlsx$/.test(name) ? {} : { pages: 40 }), ...extra });
/** a text as a regular expression matches it literally: every special character, backslash included */
export const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** a listed document's id in a prompt: its docId, or `<deal id>/<doc id>` across deals (#1162) */
export const LISTED_ID = String.raw`(?:\w+/)?doc_[0-9a-f]{24}`;
/** the ids a prompt's listing gives its documents, in order */
export const listedIds = (c: { prompt: string }) =>
  [...c.prompt.matchAll(new RegExp(`^(${LISTED_ID})(?: \\*)?: `, 'gm'))].map((m) => m[1]);
/** the id of the `n`th document a call lists, counting from 1; 'doc_?' when it lists fewer */
export const nth = (c: { prompt: string }, n: number) => listedIds(c)[n - 1] ?? 'doc_?';
export type Call = {
  model: string;
  system?: string;
  prompt: string;
  shared?: string;
  files: { id: string; name: string; text: string }[];
  /** the kept conversation this call is a turn of: check agent runs that go together are told apart by it */
  conversation?: string;
  /** the reply schema the call named, for the provider's structured-output field */
  schema?: ReplySchema;
};
export const sentNames = (c: Call) => c.files.map((f) => fromStoreName(f.name)!.name).sort();
let t = 0; export const clock = () => new Date(Date.UTC(2026, 10, 10, 9, 0, 0, t++)).toISOString();

/** the chat agent's call for earlier responses to a question being drafted: a model looking through the Q&A log */
export const isEarlierAsk = (c: { system?: string }) => !!c.system?.includes('looking through a deal\'s Q&A log');
export const isFixAsk = (c: { prompt: string }) => c.prompt.includes('It cannot be read as written');
export const isAffectsAsk = (c: { prompt: string }) => c.prompt.includes('Which of them could the new documents change?');
/** the records an affects prompt lists in its block headed by `head`, in order (#1162) */
const affectsRecords = (c: { prompt: string }, head: string) =>
  recordsIn(c.prompt.split('\n\n').find((b) => b.startsWith(head)) ?? '');
/** the ids an affects prompt lists in its block headed by `head`, in order (#1162) */
const affectsBlock = (c: { prompt: string }, head: string) => affectsRecords(c, head).map((r) => r.tag);
/** the ids an affects prompt shows: its new documents, findings and settled checklist items (#1162) */
export const affectsShown = (c: { prompt: string }) => ({
  docs: affectsBlock(c, 'These documents have just arrived'),
  findings: affectsBlock(c, "These are the deal's open findings"),
  items: affectsBlock(c, 'These are the checklist items already settled'),
});
/**
 * an affects reply naming each settled item or open finding whose words match `pattern`, with the first new document
 * shown: the fast model's answer where a test needs it to place the arrivals as a person would
 */
export function affectedMatching(c: { prompt: string }, pattern: RegExp) {
  const [doc] = affectsShown(c).docs;
  const heads = ["These are the deal's open findings", 'These are the checklist items already settled'];
  const found = heads.flatMap((head) => affectsRecords(c, head)).filter((r) => pattern.test(r.text));
  return { affected: found.map((r) => `${r.tag} ${doc}`) };
}
/** a look at responses whose pairs name the nth finding its prompt lists (F1) by that finding's id (#1162) */
export function heardAs(c: { prompt: string }, ...pairs: string[]) {
  const findings = affectsBlock(c, 'These are open findings on the deal');
  return { affected: pairs.map((p) => p.replace(/\bF(\d+)\b/g, (_m, n: string) => findings[+n - 1])) };
}
/** an affects reply whose pairs name the nth finding (F1), settled item (C7) or new document (N3) shown, by its id */
export function affectedAs(c: { prompt: string }, ...pairs: string[]) {
  const shown = affectsShown(c);
  const lists: Record<string, string[]> = { F: shown.findings, C: shown.items, N: shown.docs };
  return { affected: pairs.map((p) => p.replace(/\b([FCN])(\d+)\b/g, (_m, l: string, n: string) => lists[l][+n - 1])) };
}
export const isVerifyAsk = (c: { prompt: string }) => c.prompt.includes('does it still stand as written?') || c.prompt.includes('does it stay closed?');
/** the words that head the items of a check prompt */
const CHECK_ITEMS = `Check each of these checklist items against the documents. ${ID_ON_MARKERS}\n`;
/** the items of a prompt's `asRecords` blocks, each by the id on its marker lines (#1162), and its words */
/** the same records as `[whole, id, text]` rows, for stand-ins that read them like regex matches */
export const recordMatches = (text: string) => recordsIn(text).map((m) => [m.text, m.tag, m.text]);
const RANDOM_CODE = /^[0-9a-f-]{32,36}$/;
export const recordsIn = (text: string) =>
  [...text.matchAll(/^BEGIN DOCUMENT TEXT (\S+)\n([\s\S]*?)\nEND DOCUMENT TEXT \1$/gm)]
    .filter((m) => !RANDOM_CODE.test(m[1])) // a block of other data (the deal parties) is fenced by a random code
    .map((m) => ({ tag: m[1], text: m[2] }));
export const isDescribeAsk = (c: { prompt: string }) => c.prompt.startsWith('Describe the document ');
export const isHearAsk = (c: { prompt: string }) => c.prompt.includes('Which findings could a response change?');
/**
 * A satisfied result that says where, as a real reply must: the first document in the call that has pages, at page 1
 * (or, with only spreadsheets, a cell of the first). In the fast model's quick look no place is asked for, and none is given.
 */
export const OK = (c: Call): { result: string; where?: object[] } => {
  if (!c.prompt.includes('Add "where"')) return { result: 'ok' };
  const docs = [
    ...c.prompt.split('\n\nCheck each of these')[0].matchAll(new RegExp(`^(${LISTED_ID}): ([^\\n]*)$`, 'gm')),
  ];
  const paged = docs.find((m) => !/\.(xlsx|xlsm|xlsb|xls|ods|csv)\b/i.test(m[2]));
  const passage = 'As the item requires.';
  if (paged) return { result: 'ok', where: [quotedPage(paged[1], 1, passage)] };
  if (docs[0]) return { result: 'ok', where: [quotedCell(docs[0][1], 'Sheet1', 'A1', passage)] };
  return { result: 'ok' };
};
/** the items a check asks about, each by the id it is shown by (#1162), and its words */
export const itemsIn = (c: Call) => {
  if (!c.prompt.includes(CHECK_ITEMS)) return [];
  const asked = c.prompt.split(CHECK_ITEMS)[1].split('\n\nGive each item one')[0];
  return recordsIn(asked);
};
/** the items a search asks about, each by its id (#1162), and its words */
export const queriedIn = (c: { prompt: string }) =>
  [...c.prompt.split('\n\nThe documents in the data room')[0].matchAll(/^(\S+): (.*)$/gm)]
    .map((m) => ({ tag: m[1], text: m[2] }));
/** the rows of a listing: docId and path (#1162) */
export const listed = (c: Call) => [
  ...[...c.prompt.matchAll(/^(doc_[0-9a-f]{24})(?: \*)?: ([^\n]*)$/gm)].map((m) => ({ id: m[1], line: m[2] })),
  // a document listed as a record under its own id, as an affects question lists its new documents
  ...recordsIn(c.prompt).filter((r) => /^doc_[0-9a-f]{24}$/.test(r.tag)).map((r) => ({ id: r.tag, line: r.text })),
].map(({ id, line }) => ({ id, line, path: line.split(' — ')[0] }));

/** what the stand-in fast model knows short names to stand for, as a real one would */

type Hook = (c: Call, n: number) => unknown;
/** a turn of the check agent, which finds the documents for the items a check has none recorded for */
export const isAgentAsk = (c: { system?: string }) => !!c.system?.includes('You are checking a batch of due-diligence');
/**
 * What the stand-in check agent says unless a test says otherwise: it reads the first four documents the deal has, then cites
 * the first of them for every item as satisfied, so that the standard model, which `settle` asks next, decides.
 */
export const agentReads = (recs: Record<string, DocRecord[]>, flags?: Flags) => {
  // runs of one check go together (parallel checks, #1996), so what each was asked is kept by its own key: its kept
  // conversation, or, where the prompt carries the whole ask each turn, the ids it lists
  const runs = new Map<string, { items: AskedItem[]; answered?: unknown }>();
  const keyOf = runKeyOf();
  return (c: Call) => {
    const shown = itemsOfAgentAsk(c);
    const key = keyOf(c);
    const run = runs.get(key) ?? { items: [] };
    runs.set(key, run);
    // a kept conversation sends only what is new after its first turn, so the items are kept from the first
    if (shown.length) run.items = shown;
    const names = Object.values(recs).flat().slice(0, 4).map((r) => roomPath(r));
    if (/This is turn 1 of/.test(c.prompt) && names.length) return { tool: 'read', docs: names };
    // asked to put its answer right, a model gives its answer again: the documents are no longer listed in the ask
    if (run.answered && c.prompt.includes('Put the whole answer right')) return run.answered;
    run.answered = citeEach(c, run.items, flags);
    return run.answered;
  };
};
/**
 * A stand-in check agent for the reads of a draft, a memo and the like: on its n-th find for a request it reads the
 * documents `turns[n]` (the last turn again after that), and answers as `agentReads` does for any other ask.
 */
export const agentFinds = (recs: Record<string, DocRecord[]>, turns: DocRecord[][]) => {
  const usual = agentReads(recs);
  let finds = 0;
  return (c: Call) => {
    if (!c.prompt.includes('Find the documents that answer the request below')) return usual(c);
    if (/This is turn 1 of/.test(c.prompt)) {
      return { tool: 'read', docs: turns[Math.min(finds++, turns.length - 1)].map((r) => roomPath(r)) };
    }
    const [{ tag: id }] = recordsIn(c.prompt);
    return { items: [{ id, result: 'ok' }] };
  };
};
/**
 * What a stand-in check agent keeps for each run of a check: runs go together (parallel checks, #1996), so it is kept
 * by the run's kept conversation. Where the prompt carries the whole ask every turn, `read` finds it there.
 */
export function runState<T>(read: (c: Call) => T | undefined): (c: Call) => T | undefined {
  const byConversation = new Map<string, T>();
  return (c) => {
    const seen = read(c);
    if (c.conversation === undefined) return seen;
    if (seen !== undefined) byConversation.set(c.conversation, seen);
    return byConversation.get(c.conversation);
  };
}
/** which run of a check a turn is of: its kept conversation, else the ids its prompt lists, else the turn before */
export function runKeyOf(): (c: Call) => string {
  let last = '';
  return (c) => {
    const shown = itemsOfAgentAsk(c);
    last = c.conversation ?? (shown.length ? shown.map((it) => it.id).join(',') : last);
    return last;
  };
}
/** the items a check agent's first turn lists, by id */
const itemsOfAgentAsk = (c: Call): AskedItem[] =>
  recordsIn(c.prompt).map((m) => ({ id: m.tag, text: m.text }));
/** an item as the check agent is asked about it */
type AskedItem = { id: string; text: string };
/**
 * What the stand-in fast agent says of the items a test plants (#1553): 'finding' flags it, with the documents it
 * cites, for the standard model to settle; 'gap' says nothing was found. Any other item is passed.
 */
export type Flags = (item: AskedItem) => 'finding' | 'gap' | undefined;
/** the answer that cites every document opened so far for every item, or calls it a gap when none is */
const citeEach = (c: Call, items: AskedItem[], flags?: Flags) => {
  const opened = new Map([...c.prompt.matchAll(new RegExp(`^(${LISTED_ID}): ([^\\n]*)$`, 'gm'))].map((m) => [m[1], m[2]]));
  const place = (id: string, name: string) => (/\.(xlsx|xlsm|xlsb|xls|ods|csv)\b/i.test(name)
    ? quotedCell(id, 'Sheet1', 'A1', 'As the item requires.') : quotedPage(id, 1, 'As the item requires.'));
  const where = [...opened].map(([id, name]) => place(id, name));
  return { items: items.map((it) => ({ id: it.id, result: where.length ? flags?.(it) ?? 'ok' : 'gap', where })) };
};
/**
 * A stand-in check agent for a data room whose files are not known beforehand (end-to-end tests): it opens folders,
 * the first subfolder at each level, until one lists files, reads up to eight, and cites them for every item.
 */
export const agentWalks = (flags?: Flags) => {
  // runs of one check go together (parallel checks, #1996), so each keeps its own walk
  const walks = new Map<string, { items: AskedItem[]; reading: boolean; visited: Set<string> }>();
  const keyOf = runKeyOf();
  return (c: Call) => {
    const key = keyOf(c);
    if (/This is turn 1 of/.test(c.prompt)) {
      walks.set(key, { items: itemsOfAgentAsk(c), reading: false, visited: new Set() });
      return { tool: 'open_folder' };
    }
    const walk = walks.get(key)!;
    const { items, visited } = walk;
    if (walk.reading) return citeEach(c, items, flags);
    const listing = c.prompt.replace(/^(BEGIN|END) DOCUMENT TEXT .*\n/gm, '');   // the fence around a listing (#1709)
    const blocks = (heading: string) => [...listing.matchAll(new RegExp(`${heading}:\\n((?:  .*\\n?)+)`, 'g'))]
      .flatMap((m) => m[1].split('\n').filter(Boolean).map((l) => l.trim().split(' — ')[0]));
    const files = blocks('Files');
    if (files.length) {
      walk.reading = true;
      return { tool: 'read', docs: files.slice(0, 8) };
    }
    const next = blocks('Subfolders').find((f) => !visited.has(f));
    if (!next) return citeEach(c, items, flags);
    visited.add(next);
    return { tool: 'open_folder', folder: next };
  };
};
/**
 * A stand-in model looking for earlier responses: it searches the Q&A log for `query`, then names the questions it
 * was shown whose wording matches `pattern`
 */
export const earlierFinds = (query: string, pattern: RegExp) => (c: Call) => {
  const rows = questionRowsIn(c.prompt);
  if (!c.prompt.includes('You searched Q&A')) return { tool: 'search', what: 'qa', query };
  return { text: rows.filter((row) => pattern.test(row.question)).map((row) => row.id).join('\n') || 'None.' };
};
/** the Q&A rows a search result shows: each question's id (the code of its record) and its question text */
export const questionRowsIn = (prompt: string) => recordsIn(prompt).flatMap((r) => {
  const question = /(?:^|\n)Question: (.*)/.exec(r.text)?.[1];
  return question !== undefined && /^q_\w+$/.test(r.tag) ? [{ id: r.tag, question }] : [];
});
/** what a test may give `setup` besides the app's own options; `changes`: a Word draft's tracked changes */
type SetupMore = Partial<AiOptions> & {
  agent?: Hook; earlier?: Hook; flags?: Flags; fix?: Hook; affects?: Hook; verify?: Hook; hears?: Hook;
  describes?: boolean; describe?: Hook; wanted?: AiDocs['wanted']; away?: AiDocs['away']; changes?: AiDocs['changes'];
  pageText?: AiDocs['pageText'];
  goneRecords?: AiDocs['goneRecords'];
};
function reviewDocs(
  recs: Record<string, DocRecord[]>,
  { wanted, away, goneRecords, changes, pageText, describes }: SetupMore,
): AiDocs {
  return withEvidenceDocs({
    attachedRoom: () => 'Attachments',
    records: (d) => recs[d] ?? [],
    wanted:
      wanted ??
      (async (d, ids) =>
        (recs[d] ?? [])
          .filter((r) => ids.includes(r.docId))
          .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) }))),
    ...(away ? { away } : {}),
    ...(goneRecords ? { goneRecords } : {}),
    ...(changes ? { changes: changes } : {}),
    ...(pageText ? { pageText } : {}),
    ...(describes ? {
      describe: (dealId: string, id: string, review: { summary: string; keywords: string[] }) => {
        recs[dealId] = recs[dealId].map((doc) =>
          doc.docId !== id || doc.summary !== undefined ? doc : { ...doc, ...review });
      },
    } : {}),
  });
}

export function setup(script: Hook, recs: Record<string, DocRecord[]>, more: SetupMore = {}) {
  const calls: Call[] = [];
  const fixCalls: Call[] = [];
  const affectCalls: Call[] = [];
  const verifyCalls: Call[] = [];
  const hearCalls: Call[] = [];
  const describeCalls: Call[] = [];
  const agentCalls: Call[] = [];
  const earlierCalls: Call[] = [];
  const usage: UsageEntry[] = [];
  const all: Call[] = [];
  const {
    flags,
    agent = agentReads(recs, flags),
    earlier = (c: Call) => (c.prompt.includes('You searched Q&A')
      ? { text: 'None.' } : { tool: 'search', what: 'qa', query: 'earlier' }),
    fix = () => '{}',
    affects = () => 'I cannot say',
    verify = () => ({ stands: true }),
    hears = () => ({ affected: [] }),
    describes = false,
    describe = (c: Call) => ({
      summary: `This is ${/Describe the document (.*)\.\n/.exec(c.prompt)![1]}.`,
      keywords: ['described'],
    }),
    wanted,
    away,
    pageText,
    goneRecords,
    ...options
  } = more;
  const route = (call: Call) => {
    const hooked = <T,>(into: Call[], hook: (c: Call, n: number) => T): T => (into.push(call), hook(call, into.length));
    if (isEarlierAsk(call)) return hooked(earlierCalls, earlier);
    if (isAgentAsk(call)) return hooked(agentCalls, agent);
    if (isFixAsk(call)) return hooked(fixCalls, fix);
    if (isDescribeAsk(call)) return hooked(describeCalls, describe);
    if (isHearAsk(call)) return hooked(hearCalls, hears);
    if (isAffectsAsk(call)) return hooked(affectCalls, affects);
    if (isVerifyAsk(call)) return hooked(verifyCalls, verify);
    return hooked(calls, script);
  };
  const svc = new StandInService((c) => {
    const call = c as Call;
    all.push(call);
    const r = route(call);
    return typeof r === 'string' ? r : JSON.stringify(r);
  });
  const keeper = new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock });
  const docs = reviewDocs(recs, { wanted, away, goneRecords, changes: more.changes, pageText, describes });
  const repo = options.repo ?? memRepo(clock); let n = 0;
  const log = options.local && callLog(options.local);
  const service = log || options.gate ? wrapService(svc, options.gate, log) : svc;
  const ai = nodeAi({
    service, docs, keeper, usage: (entry) => usage.push(entry), clock,
    newId: () => `01HZZZZZZZZZZZZZZZZ${String(n++).padStart(7, '0')}`,
    retry: { sleep: async () => {} }, ...options, repo,
  });
  return {
    ai, svc, all, calls, agentCalls, earlierCalls, fixCalls, affectCalls, verifyCalls, hearCalls,
    describeCalls, usage, repo, recs,
  };
}
/** `count` changed passages of a Word draft, about 120 characters a line in the prompt (#1092) */
export const clauseChanges = (count: number): AiDocs['changes'] => async () => {
  const passages = Array.from({ length: count }, (_, k) => ({
    before: `Clause ${k + 1}: the ratio is 1.15x.`, after: `Clause ${k + 1}: the ratio is 1.20x.`,
    changes: [{ kind: 'insert' as const, by: 'sroe', at: '2026-10-01T10:00:00', text: '1.20x' }],
  }));
  return { ok: true, value: { tracked: count, complete: true, passages } };
};
/** the tracked-change lines a prompt lists */
export const wasLines = (prompt: string) => prompt.split('\n').filter((l) => l.startsWith('  - was: '));
/** a question id in the shape the app draws one (`q_` and a ULID), made from `n` so a test can name it (#1105) */
export const qid = (n: number | string) => `q_${String(n).padStart(26, '0')}`;
export const val = <T,>(r: Result<T>) => {
  expectOk(r);
  return r.value;
};
export const ask = (message: string, extra: object = {}) => ({ dealId: 'd1', message, history: [], model: 'standard', ...extra });
export async function deal(repo: Repository, id = 'd1', name = 'Project Proseware') { val(await repo.transaction({ writes: [{ kind: 'deal', id, data: { id, name }, expectedRev: null }], index: { dealId: '_', add: [{ kind: 'deal', id }] } })); }
export { finding } from './findingFixture';
export async function question(repo: Repository, id: string, n: number, text: string, response: string, extra: object = {}) { val(await repo.transaction({ writes: [{ kind: 'question', id, data: { id, dealId: 'd1', n, text, response, ...extra }, expectedRev: null }], index: { dealId: 'd1', add: [{ kind: 'question', id }] } })); }
/** What the checks file says, by item. */
export const checkLines = (shared: { files: ReadonlyMap<string, string> }) => [...shared.files]
  .filter(([name]) => name.startsWith('checks-'))
  .flatMap(([, text]) => text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)));
/** the items a per-item pick was asked about, each by its id (#1162), and what it was asked with */
export const thingsAsked = (c: Call) => {
  const asked = c.prompt.split('Which of them should be read for each of these?')[1].split('\n\nFor each, choose')[0];
  return [...asked.matchAll(/^(\S+): (.*)$/gm)].map((m) => ({ tag: m[1], what: m[2] }));
};
/** the ids of the items a per-item pick was asked about */
export const thingsIn = (c: Call) => thingsAsked(c).map((t) => t.tag);

/** a retry's prompt is the first try's plus the reason: the ids the reply named without being given them (#1665) */
export function expectAskedAgainNaming(first: string, again: string, ...named: string[]): void {
  expect(again.startsWith(first)).toBe(true);
  const reason = again.slice(first.length);
  const told = new RegExp('^\\n\\nYour last reply named .+, which you were not given\\. '
    + 'Name only the ids you were shown: those on the lines that open and close each item of the request, and '
    + 'those listed beside the documents\\.$');
  expect(reason).not.toContain('BEGIN DOCUMENT TEXT');
  expect(reason).toMatch(told);
  for (const id of named) expect(reason).toContain(id);
}

/** the retry reason naming exactly these ids, as written, in quotes (#1665) */
export const namedUngiven = (...ids: string[]) => new RegExp(
  `Your last reply named ${escaped(ids.map((id) => `"${id}"`).join(', '))}, which you were not given\\. `
  + 'Name only the ids you were shown',
);

/** what a reply that names an id it was not given is told (#1665) */
export const NOT_GIVEN = /which you were not given/;

/** waits until `ready`, or `ms`: a stand-in holds its reply until the other runs that go together have begun */
export async function holdUntil(ready: () => boolean, ms = 2_000): Promise<void> {
  const until = Date.now() + ms;
  while (!ready() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 2));
}
