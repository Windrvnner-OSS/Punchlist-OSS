import { AsyncLocalStorage } from 'node:async_hooks';
import { noteSecondary } from '../ports/secondaryErrors';
import type { Unusable } from './agentKit';
import { unusableSaid } from './retryReason';
import type { AgentRun } from './agentRun';
import { FAILED_TWICE, type ToolFailures } from './agentFailures';
import { toolCall } from './agentLedger';
import { isObject, json, modelStrings, word } from './lenient';
import { pullParts } from './workerFanIn';

export const TOOL_CALLS = 'tool_calls';
export const INLINE_CALLS = '{"tool_calls": [{"tool": …}, …]}';
export const INLINE_TURN = 'Each turn, reply with one JSON object and nothing else. '
  + `To use several tools, send ${INLINE_CALLS} with the calls below. Send the answer on its own.`
  + ' Give notes once per turn, on any call.';
export const NATIVE_TURN = 'Calls in one turn run together. Call answer on its own once you have what you need.'
  + ' Give notes once per turn, on any call.';

type Reply = Record<string, unknown>;
type Call = { reply: Reply; tool: string; at: number };

export function readAgentReply(text: string, keys: string[]): Reply | null {
  if (keys.includes(TOOL_CALLS)) {
    const adjacent = adjacentCalls(text);
    if (adjacent) return { [TOOL_CALLS]: adjacent };
  }
  return json(text, ...keys);
}

export async function usableAgentReply(text: string, keys: string[], unusable?: Unusable) {
  const reply = readAgentReply(text, keys);
  const reason = await unusableSaid(unusable, text, keys, { reply });
  return { got: reason ? null : reply, unusable: reason };
}

/** Recognize a complete sequence of adjacent objects while leaving other replies to the existing reader. */
function adjacentCalls(raw: string): Reply[] | undefined {
  const text = raw.trim().replace(/^```\w*\s*([\s\S]*)\s*```$/, '$1').trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return;
  const objects: string[] = [];
  let start = 0;
  let depth = 0;
  for (const token of text.matchAll(/"(?:\\[\s\S]|[^"\\])*"|[{}]/g)) {
    if (token[0] === '{') depth++;
    if (token[0] !== '}' || --depth !== 0) continue;
    const end = token.index + 1;
    objects.push(text.slice(start, end).trim());
    start = end;
  }
  if (objects.length < 2 || start !== text.length || objects.some((object) => !object.startsWith('{'))) return;
  const replies = objects.map((object) => json(object));
  if (replies.every((reply) => reply && word(reply.tool))) return replies as Reply[];
}

export function callsProblem(reply: Reply | null): string | false {
  if (!reply) return false;
  if (Array.isArray(reply.tool)) {
    if (reply.tool.length && reply.tool.every((item) => isObject(item) && 'id' in item && 'result' in item)) {
      return 'Give checklist answers in an object with an "items" list.';
    }
    return `Send several tool calls as ${INLINE_CALLS}.`;
  }
  if (!(TOOL_CALLS in reply)) return false;
  const members = reply[TOOL_CALLS];
  if (!Array.isArray(members) || !members.length) return 'Give at least one tool call in "tool_calls", or answer.';
  let answered = false;
  for (const [index, member] of members.entries()) {
    if (isObject(member) && word(member.tool)) continue;
    if (!answered && isObject(member) && !('tool' in member) && ('items' in member || 'text' in member)) {
      answered = true;
      continue;
    }
    return `Call ${index + 1} in "tool_calls" is not a tool call. Give each call as {"tool": …, …}.`;
  }
  if (!members.some((member) => isObject(member) && word(member.tool))) {
    return 'Send the answer on its own.';
  }
  return false;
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
  if (!wrapped && calls.length && ('text' in reply || 'items' in reply)) {
    answer = { reply, tool: '', at: 1 };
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

export const STOPPED_BEFORE_TOOL = 'The person stopped the research before this tool was used.';
export const LAST_TURN_RESULT = 'Not run: last turn.';
export const ANSWER_SHOWN = 'The answer was shown to the person.';
const ANSWER_DEFERRED = 'Not used: answer again once you have these tool results.';

function serial(call: Call): boolean {
  if (['read', 'folder', 'add_questions'].includes(call.tool)) return true;
  return call.tool === 'search' && !['qa', 'findings'].includes(searchKind(call.reply));
}

export const searchKind = (reply: Reply) => String(reply.what ?? '').trim().toLowerCase().replace(/[^a-z]/g, '');

function orderedParts(calls: Call[]): Call[][] {
  const serialCalls = calls.filter(serial);
  return calls.flatMap((call) => !serial(call) ? [[call]] : call === serialCalls[0] ? [serialCalls] : []);
}

export async function useCalls(
  run: AgentRun, turn: ReturnType<typeof callsIn>, failures: ToolFailures,
  use: (call: Call) => string | Promise<string>, pinned: (call: Call) => boolean = () => false,
): Promise<void> {
  const { calls, answer } = turn;
  const completed = new Map<Call, { text: string; state: CallScope }>();
  const folders = calls.filter(({ tool }) => tool === 'folder').length;
  const folderRoom = folders ? run.room() / folders : undefined;
  const reads = { attached: false };
  const errors = new Map<Call, unknown>();
  const keepGoing = () => !errors.size && !run.progress.stopped;
  try {
    await pullParts(orderedParts(calls), async (part) => {
      for (const call of part) {
        if (!keepGoing()) break;
        const state = { declined: false, reads, ...(call.tool === 'folder' ? { room: folderRoom } : {}) };
        try {
          const text = await inCallScope(() => use(call), state);
          completed.set(call, { text, state });
        } catch (error) {
          errors.set(call, error);
        }
      }
    }, keepGoing);
  } finally {
    const ordered = answer ? [...calls, answer].sort((left, right) => left.at - right.at) : calls;
    for (const call of ordered) {
      if (call === answer) {
        if (!errors.size) run.addToolResult('answer', ANSWER_DEFERRED, false, { callAt: call.at });
        continue;
      }
      const result = completed.get(call);
      if (!result && (!run.progress.stopped || errors.size)) continue;
      const text = result?.text ?? STOPPED_BEFORE_TOOL;
      const repeated = result?.state.declined && failures.refused(call.tool, call.reply);
      const finalText = repeated ? `${text}\n${FAILED_TWICE}` : text;
      run.addToolResult(toolCall(call.tool, call.reply), finalText, pinned(call), {
        callAt: call.at, rerun: result?.state.rerun,
      });
    }
  }
  if (errors.size) {
    const [first, ...rest] = calls.filter((call) => errors.has(call)).map((call) => errors.get(call));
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
