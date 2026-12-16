import { memoryLines } from '../domain/dealMemory';
import type { Deal, Question } from '../domain/model';
import { kebab } from './input';
import type { ActionOutcome } from '../app/dispatchCatalog';
import { failureParts, type Failure, type Result } from '../domain/result';
import { escapeLine } from './escapeLine';

export interface DealLabel { number?: number; name: string; id: string }
export type Format = 'text' | 'json';

/** Exit codes, stated in the help: 0 done, 1 refused or failed, 2 used wrongly, 3 waiting for `--approve`. */
export const EXIT = { done: 0, failed: 1, usage: 2, confirm: 3 } as const;

const FIXES: Record<string, string> = {
  notFound: 'List what exists first, for example `punchlist deals`, then pass its number or id.',
  memoryTopic: 'Run `punchlist memory` to list topics.',
  conflict: 'Read the record again with its list command, then repeat the change.',
  unreachable: 'Check that Punchlist is installed and its folder is available, then try again.',
  storageFull: 'Free some disk space, then try again.',
  failed: 'Try again; if it keeps failing, run `punchlist status`.',
  rejected: 'Run `punchlist status` to see why, then try again.',
  ambiguous: 'Pass the deal\'s number from `punchlist deals`, or its id.',
  signedOut: 'Run `punchlist login`.',
  canceled: 'Run `punchlist login` again when you are ready.',
};

const INCOMPLETE_FOLDERS =
  'Give this PC access to the folder or use a PC that can open it, then run `punchlist check` again.';
const INCOMPLETE_UNCHECKED =
  'Run the same check again; `punchlist check` goes over the whole deal.';

/** Decision: the advice for an incomplete check fits what was left out: folders no PC could open, or unchecked work. */
function incompleteFix(error: Failure): string {
  const folders = 'unreadFolders' in error && error.unreadFolders?.length;
  return folders ? INCOMPLETE_FOLDERS : INCOMPLETE_UNCHECKED;
}

function fixFor(error: Failure, command: string): string {
  const reason = 'reason' in error ? error.reason : undefined;
  const help = command === '' ? 'punchlist --help' : `punchlist ${command} --help`;
  if (reason === 'incomplete') return incompleteFix(error);
  return (reason && FIXES[reason]) || FIXES[error.kind] || `Check the arguments with \`${help}\`.`;
}

/** Hosted validation preserves the schema path, including the row and field inside a JSON flag. */
function validationHint(error: Failure): string | undefined {
  if (error.kind !== 'invalid' || !error.fields) return undefined;
  const path = Object.keys(error.fields).find(Boolean);
  if (!path) return undefined;
  const [name, ...nested] = path.split('.');
  const flag = name === 'dealId' ? 'deal' : kebab(name);
  const detail = nested.length ? ` (${nested.join('.')})` : '';
  return `--${flag}${detail}: ${error.fields[path]}`;
}

function failureBody(error: Failure, command: string, fix?: string, code?: number) {
  const { kind, agentMemory: _agentMemory, ...detail } = error;
  const hint = code === EXIT.usage ? undefined : validationHint(error);
  return {
    code: kind,
    ...detail,
    ...failureParts(error),
    hint: hint === detail.message ? undefined : hint,
    fix: fix ?? fixFor(error, command),
  };
}

function failureLines(error: Failure, command: string, fix?: string, code?: number): string[] {
  const body = failureBody(error, command, fix, code);
  const { message, fix: next, cause, hint, ...details } = { cause: undefined, ...body };
  return [
    ...(hint ? [escapeLine(hint)] : []),
    escapeLine(message),
    ...(cause ? [escapeLine(`Cause: ${cause}`)] : []),
    ...Object.entries(details).flatMap(([name, value]) => {
      if (value === undefined) return [];
      const shown = typeof value === 'string' ? escapeLine(value) : textJson(value);
      return [`${escapeLine(name)}: ${shown}`];
    }),
    escapeLine(next),
  ];
}

/** The value a caller reads: a write carries its Undo handle when it has one, a confirmation says how to approve. */
function dataOf(outcome: ActionOutcome, undoable: boolean): unknown {
  if (outcome.kind === 'action') return outcome.data;
  if (outcome.kind === 'command') {
    const data: Record<string, unknown> = { opId: outcome.opId, ...outcome.created };
    if (outcome.workstream !== undefined) data.workstream = outcome.workstream;
    if (outcome.unchanged) data.unchanged = true;
    if (outcome.affected) data.affected = outcome.affected;
    if (outcome.message) data.message = outcome.message;
    if (undoable && !outcome.unchanged) data.undo = { command: 'undo', handle: outcome.opId };
    return data;
  }
  if (outcome.kind === 'confirmation') {
    const fix = `Review what is affected, then run: punchlist --approve ${outcome.receipt}`;
    return { ...outcome, fix };
  }
  return outcome;
}

const isPage = (data: unknown): data is { items: (object | string)[]; page: number; pages: number; total: number } =>
  typeof data === 'object' && data !== null && Array.isArray((data as { items?: unknown }).items)
  && typeof (data as { page?: unknown }).page === 'number';

const scalar = (value: unknown) => ['string', 'number', 'boolean'].includes(typeof value);

/** Escape the remaining separators JSON leaves raw, keeping the value and program-owned indentation. */
export function textJson(value: unknown, indent = 0): string {
  return JSON.stringify(value, null, indent).replace(/[\u007F-\u009F\u2028\u2029]/g, (char) =>
    `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Keep each record on one line with space-separated fields and nested values as JSON. */
const recordLine = (record: object | string) => typeof record === 'string' ? escapeLine(record)
  : Object.entries(record)
  .filter(([, value]) => value !== undefined && value !== null)
  .map(([name, value]) => {
    const shown = scalar(value) ? escapeLine(String(value)) : textJson(value);
    return `${escapeLine(name)}=${shown}`;
  })
  .join(' ');

function textOf(data: unknown): string[] {
  if (isPage(data)) {
    const { items, page, pages, total, ...extra } = data;
    const rest = Object.keys(extra).length > 0 ? [`Also: ${textJson(extra)}`] : [];
    const count = escapeLine(`Page ${page} of ${pages} (${total} in all)`);
    return [...items.map(recordLine), count, ...rest];
  }
  if (data !== null && typeof data === 'object') return [textJson(data, 2)];
  return [escapeLine(String(data))];
}

/** memoryLines alternates a line with its ending, so only the even entries are numbered lines. */
function memoryTextOf({ memory, rev }: Pick<Deal, 'memory' | 'rev'>): string[] {
  const topics = memory.flatMap(({ topic, text }) => [
    escapeLine(topic),
    ...memoryLines(text).flatMap((line, index) =>
      index % 2 === 0 ? [`${index / 2 + 1}  ${escapeLine(line)}`] : []),
  ]);
  return [`rev=${rev}`, ...(topics.length ? topics : ['No memory topics.'])];
}

/** Keep the prior draft separate from the current draft state and its source list. */
function questionTextOf(question: Question): string[] {
  if (!question?.draft?.earlier) return textOf(question);
  const { earlier, ...draft } = question.draft;
  return [...textOf({ ...question, draft }), 'Earlier draft', textJson(earlier, 2)];
}

/** Preserve the text status display as JSON callers receive both retryable states (#2310). */
function statusTextOf(data: unknown): string[] {
  if (data === null || typeof data !== 'object' || !('interrupted' in data) || !Array.isArray(data.interrupted)) {
    return textOf(data);
  }
  const interrupted = (data.interrupted as { state?: string }[]).flatMap(({ state, ...operation }) =>
    state === 'failed' ? [] : [operation]);
  return textOf({ ...data, interrupted });
}

/** #2451: the editor a waiting Q&A log save is blocked by, from `log` (`waitingBy`) or `log --retry` (`by`). */
function logWaitingLine(data: unknown): string[] {
  const { state, waitingBy, by } = (data ?? {}) as { state?: unknown; waitingBy?: unknown; by?: unknown };
  // While a retry runs (`updating`) the name is from the earlier attempt, so it is not shown.
  const name = state === undefined || state === 'waiting' ? waitingBy ?? by : undefined;
  if (typeof name !== 'string' || name === '') return [];
  return [`The Q&A log is locked for editing by ${escapeLine(name)}. Punchlist will retry the save.`];
}

/** Use command-specific text where the data has a more useful plain-language form. */
function commandText(command: string, outcome: ActionOutcome, undoable: boolean): string[] {
  if (command === 'status' && outcome.kind === 'action') return statusTextOf(outcome.data);
  if (command === 'memory' && outcome.kind === 'action') {
    return memoryTextOf(outcome.data as Pick<Deal, 'memory' | 'rev'>);
  }
  if (command === 'questions' && outcome.kind === 'action' && !isPage(outcome.data)) {
    return questionTextOf(outcome.data as Question);
  }
  if (command === 'log' && outcome.kind === 'action') return [...logWaitingLine(outcome.data), ...textOf(outcome.data)];
  if (command === 'stop drafting' && outcome.kind === 'action') {
    const stop = outcome.data as { outcome: 'stopped'; dealId: string };
    if (stop.outcome === 'stopped') return [escapeLine(`Stopping Draft All for deal ${stop.dealId}`)];
  }
  return textOf(dataOf(outcome, undoable));
}

export interface RenderOptions {
  /** False for a write with no Undo, such as deleting a deal. */
  undoable?: boolean;
  /** Replaces the fix the table gives for a failure. */
  fix?: string;
  /** Overrides the exit code of a failure: 2 for a command used wrongly. */
  code?: number;
}

/** Render one result as the JSON envelope or as text, with the exit code for it (#1739). */
export function render(
  command: string, deal: DealLabel | null, outcome: Result<ActionOutcome>, format: Format,
  { undoable = true, fix, code: failureCode }: RenderOptions = {},
): { text: string; code: number } {
  const code = !outcome.ok ? failureCode ?? EXIT.failed
    : outcome.value.kind === 'confirmation' ? EXIT.confirm : EXIT.done;
  if (format === 'json') {
    const body = outcome.ok
      ? { ok: true, command, deal, data: dataOf(outcome.value, undoable) }
      : { ok: false, command, deal, error: failureBody(outcome.error, command, fix, failureCode) };
    return { text: JSON.stringify(body), code };
  }
  const head = deal ? [escapeLine(`Deal ${deal.number ?? '-'}: ${deal.name}`)] : [];
  if (!outcome.ok) {
    const lines = failureLines(outcome.error, command, fix, failureCode);
    return { text: [...head, ...lines].join('\n'), code };
  }
  return { text: [...head, ...commandText(command, outcome.value, undoable)].join('\n'), code };
}
