/**
 * The tool calls of one model turn. A turn may carry several calls (a JSON list in the reply text, or several native
 * calls): `turnOf` reads them, `callsProblem` names a bad shape, and `runCalls` runs them side by side, in call order
 * for results. Each call has its own `CallScope`, so the state one tool writes for its loop (declined, rerun, room)
 * is never charged to a call running beside it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { noted } from '../ports/errorNotes';
import { causeOf, unreachable } from './aiFailure';
import { STOPPED_TOOL, inToolScope, stoppedBy } from './agentStop';
import { sameDoc } from './agentBatches';
import type { DealDoc, Sent } from './agentKit';
import { UnreadQaLog, type AgentRun } from './agentRun';
import { isDocumentAccessFailure } from './documentAccess';
import { isChecklistRefusal } from './checklistRunState';
import { isObject, modelStrings, topLevelObjects } from './lenient';
import { isStopCut } from './stopCut';
import { toolCall } from './agentLedger';
import { FAILED_TWICE, type ToolFailures } from './agentFailures';
import { pullParts } from './workerFanIn';

type Call = Record<string, unknown>;

/** what the turn's calls share: whether a read has already begun this turn's attachment (the next one appends) */
export class TurnReads {
  begun = false;
}

/** the run state one tool call writes for its loop (decision: per-call run state, never shared by calls of a turn) */
export class CallScope {
  /** whether the call declined its arguments (`run.refuse`): counted toward stopping a call that keeps failing */
  declined = false;
  /** whether the call's tool threw: its result is the failure text (a thrown tool error, not a declined argument) */
  failed = false;
  /** how to ask the same call again when a checkpoint reruns it */
  rerun?: () => void;
  /** the characters this call's result may add to the prompt, when the turn split the room among its calls */
  room?: number;

  constructor(readonly turn = new TurnReads()) {}
}

const scopes = new AsyncLocalStorage<CallScope>();

export const currentCall = (): CallScope | undefined => scopes.getStore();

export const inCallScope = <T>(scope: CallScope, call: () => T): T => scopes.run(scope, call);

/** the scope of the call being run; a tool that writes per-call state outside any call is a bug, so this throws */
export function callScope(): CallScope {
  const scope = scopes.getStore();
  if (!scope) throw new Error('A tool wrote per-call state outside a tool call.');
  return scope;
}

/** what a call not yet started is told when the person has stopped the research */
export const NOT_STARTED_TOOL = 'The person stopped the research before this tool was used.';

/** a call's result: `at` is the call's position among the turn's calls */
export type CallResult = {
  call: Call; text: string; declined: boolean; failed: boolean; isError?: boolean; rerun?: () => void; at: number;
};

/** A tool may return an error flag from its own command handler without throwing. */
export type CallOutput = string | { text: string; isError?: boolean };

/** the tool a call names, as the loops dispatch it */
export const toolOf = (call: Call): string => String(call.tool).trim().toLowerCase();

const isCall = (value: unknown): value is Call =>
  isObject(value) && typeof value.tool === 'string' && !!value.tool.trim();

/**
 * The calls and the answer of a reply. `tool` a string is one call; `tool` a list holds the calls in order, and a
 * member with no `tool` is the answer (a native answer arrives as its arguments); a reply with neither is the answer.
 * The notes are every call's notes, joined in call order, so none is dropped.
 */
export function turnOf(reply: Call): TurnCalls {
  const listed = Array.isArray(reply.tool);
  const members = listed ? (reply.tool as unknown[]).filter(isObject) : [reply];
  const calls = members.filter(isCall);
  const positions = members.flatMap((member, at) => isCall(member) ? [at] : []);
  const answerAt = listed ? members.findIndex((member) => !('tool' in member)) : -1;
  const answer = listed ? members[answerAt] ?? null : calls.length ? null : reply;
  const notes = calls.flatMap((call) => modelStrings(call, 'notes')).join(' ');
  return { calls, answer, notes, positions, answerAt: answerAt < 0 ? undefined : answerAt };
}

/** a turn read as its calls, each call's position in the reply, the answer (and its position) and the notes */
export type TurnCalls = {
  calls: Call[]; answer: Call | null; notes: string; positions: number[]; answerAt: number | undefined;
};

/** The validation text for a reply whose calls are badly shaped, or false (re-asked on the rejected-reply path). */
export function callsProblem(text: string, reply: Call | null): string | false {
  if (reply && Array.isArray(reply.tool)) return listProblem(reply.tool);
  const objects = topLevelObjects(text);
  const calls = objects.filter((object) => 'tool' in object).length;
  if (calls > 1) return 'Send several tool calls as one JSON list: [{"tool": …}, {"tool": …}].';
  // nothing is dropped silently: a loose object beside a call would be dropped
  return calls && objects.length > calls ? LOOSE_BESIDE_CALL : false;
}

const LOOSE_BESIDE_CALL = 'A tool call and other JSON sit loose in your reply: send them as one JSON list.';
const SEVERAL_ANSWERS =
  'Your list holds more than one answer: give one answer, with no tool call, once you are done.';

function listProblem(list: unknown[]): string | false {
  if (!list.length) return 'Your list holds no tool call. Call a tool or answer.';
  const bad = list.findIndex((member) => !isObject(member) || ('tool' in member && !isCall(member)));
  if (bad < 0 && list.filter((member) => !isCall(member)).length > 1) return SEVERAL_ANSWERS;
  return bad < 0 ? false : `Call ${bad + 1} of your list is not a tool call: give each call as {"tool": …, …}.`;
}

/**
 * An error that ends the whole run, not just its call: an unreachable service, a quota, a document access failure,
 * and an unreadable Q&A log (a run that cannot read the log must not acknowledge a pasted import).
 */
const endsRun = (error: unknown): boolean => unreachable(error) || isDocumentAccessFailure(error)
  || isChecklistRefusal(error) || isStopCut(error) || error instanceof UnreadQaLog;

/** Calls that share state start only after the preceding call has finished. */
export async function runCallsInOrder<T>(
  calls: readonly T[], use: (call: T) => Promise<void>, keepGoing = () => true,
): Promise<void> {
  for (const call of calls) {
    if (!keepGoing()) break;
    await use(call);
  }
}

/**
 * Run the calls of one turn and give their results in call order. Calls start in call order; the calls named in
 * `oneAtATime` (they write shared run state) are one part of the pool and run one after another, the rest side by side.
 * A call's own error is its result; a run-level error stops further calls, the started ones finish, and the first such
 * error in call order is thrown. `settle` is given the finished results, in call order, before the results are returned
 * or the error is thrown, so a run that ends on one call's error still records what its siblings found.
 */
export async function runCalls(
  run: AgentRun, calls: Call[], use: (call: Call, at: number) => Promise<CallOutput>, oneAtATime: ReadonlySet<string>,
  settle: (done: CallResult[]) => void = () => undefined,
): Promise<CallResult[]> {
  const results: CallResult[] = [];
  const fatal: { at: number; error: unknown }[] = [];
  const turn = new TurnReads();
  const rooms = roomShares(run, calls);
  const runOne = async (at: number) => {
    const scope = new CallScope(turn);
    scope.room = rooms[at];
    const call = calls[at];
    const output = await inCallScope(scope, () => outputOfCall(run, scope, () => use(call, at)))
      .catch((error: unknown) => {
        fatal.push({ at, error });
        throw error;
      });
    const result = typeof output === 'string' ? { text: output } : output;
    results[at] = { call, ...result, declined: scope.declined, failed: scope.failed, rerun: scope.rerun, at };
  };
  let pulled: unknown;
  await pullParts(partsOf(calls, oneAtATime), (part) => runCallsInOrder(part, runOne, () => !fatal.length))
    .catch((error: unknown) => {
      if (!fatal.length) throw error;
      pulled = error;
    });
  if (fatal.length) {
    settle(results.filter(Boolean));
    throw firstInCallOrder(fatal, pulled);
  }
  const notStarted = (call: Call, at: number): CallResult => (
    { call, text: NOT_STARTED_TOOL, declined: false, failed: false, at });
  const all = calls.map((call, at) => results[at] ?? notStarted(call, at));
  settle(all);
  return all;
}

/** the tool whose result is sized to the room, so the turn's calls of it share the room (decision: #480) */
const SIZED_TO_ROOM = 'folder';

/** each call's share of the room: equal among the turn's folder calls when there are several, else none (the whole) */
function roomShares(run: AgentRun, calls: Call[]): (number | undefined)[] {
  const sized = calls.filter((call) => toolOf(call) === SIZED_TO_ROOM).length;
  const share = sized > 1 ? run.room() / sized : undefined;
  return calls.map((call) => toolOf(call) === SIZED_TO_ROOM ? share : undefined);
}

/** the call positions as pool parts: the serial calls as one part where the first of them is, the others alone */
function partsOf(calls: Call[], oneAtATime: ReadonlySet<string>): number[][] {
  const serial = calls.flatMap((call, at) => oneAtATime.has(toolOf(call)) ? [at] : []);
  const parts = calls.flatMap((_call, at) => serial.includes(at) ? [] : [[at]]);
  return serial.length ? [...parts, serial].sort((a, b) => a[0] - b[0]) : parts;
}

/** a call's own failure is its result: the provider's exact text kept, noted, and counted as declined (decision) */
async function outputOfCall(run: AgentRun, scope: CallScope, use: () => Promise<CallOutput>): Promise<CallOutput> {
  if (run.progress.stopped || run.progress.toolStop.signal.aborted) return NOT_STARTED_TOOL;
  try {
    return await inToolScope(run, use);
  } catch (error) {
    if (stoppedBy(run, error)) {
      noted(error, 'stopping research');
      return STOPPED_TOOL;
    }
    if (endsRun(error)) throw error;
    noted(error, 'running a tool call');
    scope.declined = true;
    scope.failed = true;
    return `The tool failed: ${causeOf(error)}`;
  }
}

/**
 * The run-level error to throw: the first in call order. `pullParts` already notes every failure but the one it
 * throws (`pulled`), so that one is noted here when another error is thrown in its place.
 */
function firstInCallOrder(fatal: { at: number; error: unknown }[], pulled: unknown): unknown {
  const [first] = [...fatal].sort((a, b) => a.at - b.at);
  if (pulled !== first.error) noted(pulled, 'finishing a turn of tool calls');
  return first.error;
}

/**
 * The attachment the turn's earlier reads made: a later read of the same turn adds to it, up to the read tool's width.
 * The turn's first read, and any read outside a turn of calls, starts a fresh attachment (decision: reads in a turn).
 */
export function readsOfTurn<T>(whole: T[]): T[] {
  return currentCall()?.turn.begun ? whole : [];
}

/**
 * the documents a read may still attach this turn, and how many more fit the width. A whole-document read skips what
 * the turn already attached. A sheet or range read (`ranged`) keeps its workbook, since another range is another
 * read, and does not count that workbook's earlier attachments against the width: it adds no further document.
 */
export function unreadInTurn(
  whole: Sent[], docs: DealDoc[], width: number, ranged = false,
): { docs: DealDoc[]; width: number } {
  const kept = readsOfTurn(whole);
  if (ranged) {
    const others = kept.filter((sent) => !docs.some((doc) => sameDoc(sent, doc)));
    return { docs, width: Math.max(0, width - others.length) };
  }
  const fresh = docs.filter((doc) => !kept.some((sent) => sameDoc(sent, doc)));
  return { docs: fresh, width: Math.max(0, width - kept.length) };
}

/** the turn's attachment with this read's documents added; the next read of this turn appends to it in turn */
export function addReads<T>(whole: T[], mine: T[]): T[] {
  const kept = readsOfTurn(whole);
  const scope = currentCall();
  if (scope) scope.turn.begun = true;
  return [...kept, ...mine];
}

/** what the answer's place gets when calls came beside it: the model is told, nothing is silent */
export const NOT_USED =
  'Not used: an answer is taken from a turn with no tool call. Answer again once you have these results.';

/** a call of the turn with its result, at its position in the reply; the answer beside calls is one of them */
export type Settled = {
  tool: string;
} & CallResult;

/**
 * Run the calls of a turn (`runCalls`) and hand `settle` every result in the reply's order, the answer beside the
 * calls (if any) at its own position with `NOT_USED`. `use` is given each call's tool name and the call.
 */
export async function runTurn(
  run: AgentRun, turn: TurnCalls, use: (tool: string, call: Call) => Promise<CallOutput>,
  oneAtATime: ReadonlySet<string>, settle: (items: Settled[]) => void,
): Promise<void> {
  const inReplyOrder = (done: CallResult[]): Settled[] => {
    const calls = done.map((result) => ({ ...result, tool: toolOf(result.call), at: turn.positions[result.at] }));
    const unused = turn.answer && turn.answerAt !== undefined
      ? [{ tool: 'answer', call: turn.answer, text: NOT_USED, declined: false, failed: false, at: turn.answerAt }] : [];
    return [...calls, ...unused].sort((a, b) => a.at - b.at);
  };
  await runCalls(run, turn.calls, (call) => use(toolOf(call), call), oneAtATime, (done) => settle(inReplyOrder(done)));
}

/**
 * Put a turn's results in the ledger, in the reply's order. A declined call is counted once each, in call order, by the
 * tool failures (#1663): the second time the same call is declined, its result carries FAILED_TWICE.
 */
export function recordCalls(
  run: AgentRun, failures: ToolFailures, items: Settled[], pinned: (tool: string) => boolean = () => false,
): void {
  for (const { tool, call, text, declined, failed, isError, rerun, at } of items) {
    const again = declined && failures.refused(tool, call);
    const told = again ? `${text}\n${FAILED_TWICE}` : text;
    run.addToolResult(toolCall(tool, call), told, pinned(tool), { callAt: at, rerun, failed, isError });
  }
}

/** a read call's arguments without the handles a listing showed: they are valid names for the id check */
export function withoutListedReads(args: Call, shown: ReadonlySet<string>): Call {
  if (!Array.isArray(args.docs)) return args;
  return { ...args, docs: args.docs.filter((name) => typeof name !== 'string' || !shown.has(name)) };
}

/** a call of a list with the listed handles taken off its read arguments: native `{name, args}` or in-line */
export function withoutListedHandles(call: unknown, shown: ReadonlySet<string>): unknown {
  if (!isObject(call)) return call;
  if (call.name === 'read' && isObject(call.args)) return { ...call, args: withoutListedReads(call.args, shown) };
  return call.tool === 'read' ? withoutListedReads(call, shown) : call;
}

/** Memory commands carry file data that can quote references from earlier runs. */
export function withoutMemoryArguments(call: unknown): unknown {
  if (!isObject(call)) return call;
  if (call.name === 'memory' && isObject(call.args)) return { ...call, args: {} };
  return typeof call.tool === 'string' && toolOf(call) === 'memory' ? { tool: 'memory' } : call;
}
