import { AsyncLocalStorage } from 'node:async_hooks';
import { noteSecondary } from '../ports/secondaryErrors';
import type { AgentRun } from './agentRun';
import { FAILED_TWICE, type ToolFailures } from './agentFailures';
import { toolCall } from './agentLedger';
import { isObject, json, modelStrings, topLevelObjects, word } from './lenient';
import { NOT_RUN_RESULT, replyOfCall, type Conversed } from './service';
import { currentStopSignal } from './signInToken';
import { pullParts } from './workerFanIn';

export const TOOL_CALLS = 'tool_calls';
export const INLINE_CALLS = '{"tool_calls": [{"tool": …}, …]}';
export const INLINE_TURN = 'Each turn, reply with one JSON object and nothing else. '
  + `To use several tools, send ${INLINE_CALLS} with the calls below. Send the answer on its own.`
  + ' Give notes once per turn, on any call.';
export const NATIVE_TURN = 'Calls in one turn run together. Call answer on its own once you have what you need.'
  + ' Give notes once per turn, on any call.';

const REPLY_PROBLEM = Symbol('agent reply problem');
type Reply = Record<string, unknown> & { [REPLY_PROBLEM]?: string };
type Call = { reply: Reply; tool: string; at: number };

const hasAnswerFields = (reply: Reply) => 'items' in reply || 'text' in reply;
const hasCalls = (reply: Reply) => 'tool' in reply || TOOL_CALLS in reply;
const isAnswer = (reply: Reply) => !hasCalls(reply) && hasAnswerFields(reply);
const invalidReply = (problem: string): Reply => ({ [REPLY_PROBLEM]: problem });

function readSeveralObjects(objects: (Reply | null)[]): Reply {
  const callObjects = objects.filter((reply): reply is Reply => !!reply && hasCalls(reply));
  if (objects.some((reply) => reply && hasAnswerFields(reply)
    && callObjects.some((call) => call !== reply))) {
    return invalidReply('The reply contains both tool calls and an answer. Send the answer on its own.');
  }
  const answers = objects.filter((reply) => reply && isAnswer(reply));
  if (answers.length > 1) return invalidReply('The reply contains more than one answer. Send one answer.');
  if (callObjects.length !== objects.length) {
    return invalidReply('The reply contains several objects. Send one answer or only tool calls.');
  }
  return collectCalls(callObjects);
}

function collectCalls(objects: Reply[]): Reply {
  const calls: unknown[] = [];
  for (const reply of objects) {
    const problem = callsProblem(reply);
    if (problem) return invalidReply(problem);
    if (TOOL_CALLS in reply) calls.push(...reply[TOOL_CALLS] as unknown[]);
    else calls.push(reply);
  }
  return { [TOOL_CALLS]: calls };
}

export function readAgentReply(text: string, keys: string[]): Reply | null {
  if (keys.includes(TOOL_CALLS)) {
    const objects = topLevelObjects(text);
    if (objects.length > 1) return readSeveralObjects(objects);
  }
  return json(text, ...keys);
}

export function readConversedReply({ calls = [], text }: Conversed, keys: string[]): Reply | null {
  if (calls.length > 1) return { [TOOL_CALLS]: calls.map(replyOfCall) };
  return calls[0] ? replyOfCall(calls[0]) : readAgentReply(text, keys);
}

function bareListProblem(members: unknown[]): string {
  if (members.length && members.every((item) => isObject(item) && 'id' in item && 'result' in item)) {
    return 'Give checklist answers in an object with an "items" list.';
  }
  return `Send several tool calls as ${INLINE_CALLS}.`;
}

const isToolCall = (member: unknown): boolean => isObject(member) && !!word(member.tool);

function wrapperProblem(members: unknown): string | false {
  if (!Array.isArray(members) || !members.length) return 'Give at least one tool call in "tool_calls", or answer.';
  let answered = false;
  for (const [index, member] of members.entries()) {
    if (isToolCall(member)) continue;
    if (answered || !isObject(member) || !isAnswer(member)) {
      return `Call ${index + 1} in "tool_calls" is not a tool call. Give each call as {"tool": …, …}.`;
    }
    answered = true;
  }
  return members.some(isToolCall) ? false : 'Send the answer on its own.';
}

export function callsProblem(reply: Reply | null): string | false {
  if (!reply) return false;
  if (reply[REPLY_PROBLEM]) return reply[REPLY_PROBLEM];
  if (Array.isArray(reply.tool)) return bareListProblem(reply.tool);
  return TOOL_CALLS in reply && wrapperProblem(reply[TOOL_CALLS]);
}

export function callsIn(reply: Reply): { calls: Call[]; answer?: Call; notes: string } {
  const wrapped = Array.isArray(reply[TOOL_CALLS]);
  const members = wrapped ? reply[TOOL_CALLS] as unknown[] : [reply];
  const calls: Call[] = [];
  let answer: Call | undefined;
  for (const [at, member] of members.entries()) {
    if (!isObject(member)) continue;
    const tool = word(member.tool);
    const call = { reply: member, tool, at };
    if (tool) calls.push(call);
    else answer = call;
  }
  const notes = members.flatMap((member) => isObject(member) ? modelStrings(member, 'notes') : []).join(' ');
  return { calls, answer, notes };
}

type ReadState = { attached: boolean };
type CallScope = { declined: boolean; rerun?: () => void; room?: number; reads: ReadState };
const scope = new AsyncLocalStorage<CallScope>();

export const currentCall = () => scope.getStore();
export function inCallScope<T>(use: () => T, state: CallScope = { declined: false, reads: { attached: false } }): T {
  return scope.run(state, use);
}

export const LAST_TURN_RESULT = 'Not run: last turn.';
export const ANSWER_SHOWN = 'The answer was shown to the person.';
const ANSWER_DEFERRED = 'Not used: answer again once you have these tool results.';

export const searchKind = (reply: Reply) => String(reply.what ?? '').trim().toLowerCase().replace(/[^a-z]/g, '');

function serial(call: Call, afterAddQuestions: boolean): boolean {
  if (['read', 'folder', 'brief', 'add_questions'].includes(call.tool)) return true;
  if (call.tool !== 'search') return false;
  const kind = searchKind(call.reply);
  if (kind === 'qa') return afterAddQuestions;
  return kind !== 'findings';
}

/** Later starts wait behind a serial call that is still waiting for its predecessor. */
function inStartOrder(work: (call: Call) => Promise<void>, keepGoing: () => boolean) {
  let lastStart = Promise.resolve();
  let lastSerial = Promise.resolve();
  let afterAddQuestions = false;
  return (call: Call): Promise<void> => {
    const alone = serial(call, afterAddQuestions);
    if (call.tool === 'add_questions') afterAddQuestions = true;
    const before = alone ? Promise.all([lastStart, lastSerial]) : lastStart;
    const started = Promise.withResolvers<void>();
    lastStart = started.promise;
    const running = before.then(async () => {
      started.resolve();
      if (keepGoing()) await work(call);
    });
    if (alone) lastSerial = running;
    return running;
  };
}

type CallResult = { text: string; state: CallScope };
type CallResults = {
  completed: Map<Call, CallResult>;
  errors: Map<Call, unknown>;
  stopped: () => boolean;
};

function recordCalls(
  run: AgentRun, { calls, answer }: ReturnType<typeof callsIn>, results: CallResults, failures: ToolFailures,
  pinned: (call: Call) => boolean,
): void {
  const ordered = answer ? [...calls, answer].sort((left, right) => left.at - right.at) : calls;
  for (const call of ordered) {
    if (call === answer) {
      if (!results.errors.size) run.addToolResult('answer', ANSWER_DEFERRED, false, { callAt: call.at });
      continue;
    }
    const result = results.completed.get(call);
    if (!result && (!results.stopped() || results.errors.has(call))) continue;
    recordCall(run, call, result, failures, pinned(call));
  }
}

function recordCall(
  run: AgentRun, call: Call, result: CallResult | undefined, failures: ToolFailures, pinned: boolean,
): void {
  const text = result?.text ?? NOT_RUN_RESULT;
  const repeated = result?.state.declined && failures.refused(call.tool, call.reply);
  run.addToolResult(toolCall(call.tool, call.reply), repeated ? `${text}\n${FAILED_TWICE}` : text, pinned, {
    callAt: call.at, rerun: result?.state.rerun,
  });
}

export async function useCalls(
  run: AgentRun, turn: ReturnType<typeof callsIn>, failures: ToolFailures,
  use: (call: Call) => string | Promise<string>, pinned: (call: Call) => boolean = () => false,
): Promise<void> {
  const completed = new Map<Call, CallResult>();
  const errors = new Map<Call, unknown>();
  const stop = currentStopSignal();
  const stopped = () => run.progress.stopped || run.progress.toolStop.signal.aborted || !!stop?.aborted;
  const keepGoing = () => !errors.size && !stopped();
  const folders = turn.calls.filter(({ tool }) => tool === 'folder').length;
  const folderRoom = folders ? run.room() / folders : undefined;
  const reads = { attached: false };
  const execute = async (call: Call) => {
    const state = { declined: false, reads, room: call.tool === 'folder' ? folderRoom : undefined };
    try {
      const text = await inCallScope(() => use(call), state);
      completed.set(call, { text, state });
    } catch (error) {
      errors.set(call, error);
    }
  };
  try {
    await pullParts(turn.calls, inStartOrder(execute, keepGoing), keepGoing);
  } finally {
    recordCalls(run, turn, { completed, errors, stopped }, failures, pinned);
  }
  if (errors.size) {
    const [first, ...rest] = turn.calls.filter((call) => errors.has(call)).map((call) => errors.get(call));
    noteSecondary(rest, 'finishing other tool calls');
    throw first;
  }
}

export function textWithoutListedReads(text: string, keys: string[], shown: ReadonlySet<string>, reply?: Reply | null) {
  if (!shown.size) return text;
  const withoutListedReads = (args: Reply): Reply => Array.isArray(args.docs) ? {
    ...args, docs: args.docs.filter((name) => typeof name !== 'string' || !shown.has(name)),
  } : args;
  const parsed = reply ?? readAgentReply(text, keys);
  if (word(parsed?.tool) === 'read' && parsed) return JSON.stringify(withoutListedReads(parsed));
  const members = parsed?.[TOOL_CALLS];
  if (Array.isArray(members)) {
    return JSON.stringify({ [TOOL_CALLS]: members.map((call) =>
      isObject(call) && word(call.tool) === 'read' ? withoutListedReads(call) : call) });
  }
  return text;
}
