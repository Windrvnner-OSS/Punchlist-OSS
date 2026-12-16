/**
 * One batch of checklist items put to the check agent (agentCheckLoop.ts): the agent finds the documents, and each item
 * comes out as `ok` or a `finding` with the places it rests on, a `gap` with the searches that came up empty, or a
 * `weak` look that could not be used. Nothing is dropped: an item the agent left out, or never got to, is a gap, and a
 * run that failed is weak, never a gap. The caller (ai.ts) settles what the agent cites and writes what comes out.
 */
import { causeOf } from './aiFailure';
import type { Source } from '../domain/model';
import type { MemoryChange } from '../ports';
import { asRecord, asRecords, ID_ON_MARKERS } from './documentData';
import type { Checked, CheckQuestion } from './agentCheckLoop';

/**
 * a checklist item's words as the check lists them under its id: its section and subsection headings in brackets when
 * it has them, then its words (#1162). The headings are part of what the item asks.
 */
export const checkText = (it: { text: string; heads?: string }) => (it.heads ? `[${it.heads}] ${it.text}` : it.text);

/** an item as a record the model is shown: its id, and its words with their headings */
const headed = (it: CheckedItemText) => ({ id: it.id, text: checkText(it) });

/** what the model is told about the headings in brackets that `checkText` puts before an item's words */
export const HEADINGS_NOTE = 'An item may name its section and subsection in square brackets before its words; '
  + 'they are part of what the item asks.';

/** a checklist item as the check needs it */
type CheckedItemText = { id: string; text: string; heads?: string };

/** what one batch is run through: the agent, the model it works on, and the deal */
interface CheckRun {
  agent: { check(question: CheckQuestion): Promise<Checked> };
  model: string;
  dealId: string;
  memory?: CheckQuestion['memory'];
  /** the deal's party scope rule (partyScope.ts), put in the message the agent is asked */
  scope?: string;
  /** keeps why a run carried on after an error, such as a correction that failed after items were answered */
  kept?: (cause: string) => void;
}
export type CheckMemoryResult = Pick<Checked, 'memory' | 'memoryNotes'>;
export type BatchResults = Map<string, BatchResult> & CheckMemoryResult;
type Trail = { q: string; n: number }[];
export type BatchResult =
  | { kind: 'ok' | 'finding'; where: Source[]; trail: Trail; labels?: { doc: string; about: unknown }[] }
  | { kind: 'gap'; need?: string; trail: Trail; read: string[]; closed?: string[]; unread?: string[] }
  | { kind: 'weak'; why: string };

const ASK = `Check each of these checklist items against the data room. ${ID_ON_MARKERS} ${HEADINGS_NOTE} `
  + 'Find the documents that settle each one yourself, and read a document before you cite it.';
const FAILED = 'The documents could not be searched.';
/** the failure's words, with the service's own text beside them when the run kept it */
const failedWhy = (done: Checked) => (done.cause ? `${FAILED} (${done.cause})` : FAILED);
const NO_PLACE = 'The places it named could not be opened.';

/** the question for a batch: its items by id; the deal's own tools are the agent's */
const questionFor = (run: CheckRun, items: CheckedItemText[]): CheckQuestion => ({
  deals: [run.dealId],
  withDeal: false,
  model: run.model,
  message: `${ASK}\n\n${asRecords(items.map(headed))}${run.scope ? `\n\n${run.scope}` : ''}`,
  about: '',
  history: '',
  must: {},
  items: items.map((it) => it.id),
  memory: run.memory,
});

/** one item's result from what the agent answered; an item it did not answer is a gap with the batch's trail */
function resultOf(done: Checked, id: string): BatchResult {
  const got = done.items.find((x) => x.id === id);
  const gap = (need?: string): BatchResult => ({
    kind: 'gap', ...(need ? { need } : {}), trail: done.trail, read: done.docs,
    ...(done.closed.length ? { closed: done.closed } : {}),
    ...(done.unread.length ? { unread: done.unread } : {}),
  });
  if (!got || got.result === 'gap') return gap(got?.need || undefined);
  if (!got.where.length) return { kind: 'weak', why: NO_PLACE };
  return { kind: got.result, where: got.where, trail: done.trail, labels: got.labels };
}

/** a batch of items checked; throws only when the service cannot be reached */
export async function checkBatch(run: CheckRun, items: CheckedItemText[]): Promise<BatchResults> {
  const done = await run.agent.check(questionFor(run, items));
  const out = new Map<string, BatchResult>();
  if (!done.refusal && done.cause && done.outcome !== 'failed') run.kept?.(done.cause);
  for (const it of items) {
    if (done.refusal && !done.items.some(({ id }) => id === it.id)) {
      out.set(it.id, { kind: 'weak', why: causeOf(done.refusal) });
      continue;
    }
    out.set(it.id, done.outcome === 'failed' ? { kind: 'weak', why: failedWhy(done) } : resultOf(done, it.id));
  }
  return Object.assign(out, checkMemory(done));
}

function checkMemory({ memory, memoryNotes }: CheckMemoryResult): CheckMemoryResult {
  return { ...(memory?.length ? { memory } : {}), ...(memoryNotes?.length ? { memoryNotes } : {}) };
}

/** Keep the last file change per topic in the check journal's existing order. */
export function combineCheckMemory(results: CheckMemoryResult[]): CheckMemoryResult {
  const changes = new Map<string, MemoryChange>();
  const notes: string[] = [];
  for (const { memory, memoryNotes } of results) {
    for (const change of memory ?? []) changes.set(change.topic, change);
    notes.push(...memoryNotes ?? []);
  }
  return checkMemory({ memory: [...changes.values()], memoryNotes: notes });
}

const RECHECK = `This finding was raised on the deal earlier. ${ID_ON_MARKERS} Find the documents that show `
  + 'whether it still stands as '
  + 'written, including the current draft when the clues indicate it, and read them before you answer. '
  + 'Answer with result "ok" when they show that it still stands, "finding" when they show that it does not, '
  + '"gap" when the data room has nothing on it.';

/** the request to find the documents a question or a draft is answered from, for `findDocuments` */
export const FIND_FOR = `${ID_ON_MARKERS} Find the documents that answer the request below, `
  + 'and read them before you answer. Answer with result "ok" once you have read what it needs, '
  + '"gap" when the data room has nothing on it.';

/**
 * The documents the agent reads to answer `request` (`lead`: how it is put to the agent; by default, whether a finding
 * still stands), by id. Nothing is picked for it; what it opens is what it chose, and so is what it could not
 * open. A run that ran out of turns gives what it had read by then; a run that failed having read nothing, or the
 * service not being reachable, throws.
 */
export async function findDocuments(
  run: CheckRun, request: { id: string; text: string },
  { lead = RECHECK, memory }: { lead?: string; memory?: (result: CheckMemoryResult) => void | Promise<void> } = {},
): Promise<string[]> {
  const question = questionFor(run, [request]);
  const done = await run.agent.check({ ...question, message: `${lead}\n\n${asRecord(request.id, request.text)}` });
  await memory?.(checkMemory(done));
  if (done.outcome === 'failed' && !done.docs.length) throw new Error(failedWhy(done));
  if (done.cause) run.kept?.(done.cause);
  // a document it chose but could not open stays among them: the read that follows then fails on it, and a document
  // that is not there is never taken for one that says nothing
  return [...done.docs, ...done.unread];
}
