/**
 * The tool calls of one model turn. A turn may carry several calls (a JSON list in the reply text, or several native
 * calls): `turnOf` reads them, `callsProblem` names a bad shape, and `runCalls` runs them side by side, in call order
 * for results. Each call has its own `CallScope`, so the state one tool writes for its loop (declined, rerun, room)
 * is never charged to a call running beside it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isObject, modelStrings, topLevelObjects } from './lenient';

type Call = Record<string, unknown>;

/** what the turn's calls share: whether a read has already begun this turn's attachment (the next one appends) */
export class TurnReads {
  begun = false;
}

/** the run state one tool call writes for its loop (decision: per-call run state, never shared by calls of a turn) */
export class CallScope {
  /** whether the call declined its arguments (`run.refuse`): counted toward stopping a call that keeps failing */
  declined = false;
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

const isCall = (value: unknown): value is Call =>
  isObject(value) && typeof value.tool === 'string' && !!value.tool.trim();

/**
 * The calls and the answer of a reply. `tool` a string is one call; `tool` a list holds the calls in order, and a
 * member with no `tool` is the answer (a native answer arrives as its arguments); a reply with neither is the answer.
 * The notes are every call's notes, joined in call order, so none is dropped.
 */
export function turnOf(reply: Call): { calls: Call[]; answer: Call | null; notes: string } {
  const members = Array.isArray(reply.tool) ? reply.tool.filter(isObject) : [reply];
  const calls = members.filter(isCall);
  const answer = Array.isArray(reply.tool) ? members.find((member) => !('tool' in member)) ?? null
    : calls.length ? null : reply;
  const notes = calls.flatMap((call) => modelStrings(call, 'notes')).join(' ');
  return { calls, answer, notes };
}

/** The validation text for a reply whose calls are badly shaped, or false (re-asked on the rejected-reply path). */
export function callsProblem(text: string, reply: Call | null): string | false {
  if (reply && Array.isArray(reply.tool)) return listProblem(reply.tool);
  const several = topLevelObjects(text).filter((object) => 'tool' in object).length > 1;
  return several ? 'Send several tool calls as one JSON list: [{"tool": …}, {"tool": …}].' : false;
}

function listProblem(list: unknown[]): string | false {
  if (!list.length) return 'Your list holds no tool call. Call a tool or answer.';
  const bad = list.findIndex((member) => !isObject(member) || ('tool' in member && !isCall(member)));
  return bad < 0 ? false : `Call ${bad + 1} of your list is not a tool call: give each call as {"tool": …, …}.`;
}

