import type { ActionOutcome } from '../app/dispatchCatalog';
import type { Failure, Result } from '../domain/result';

export interface DealLabel { number?: number; name: string; id: string }
export type Format = 'text' | 'json';

/** Exit codes, stated in the help: 0 done, 1 refused or failed, 2 used wrongly, 3 waiting for `--approve`. */
export const EXIT = { done: 0, failed: 1, usage: 2, confirm: 3 } as const;

const FIXES: Record<string, string> = {
  invalid: 'Check the arguments with `punchlist <command> --help`.',
  notFound: 'List what exists first, for example `punchlist deals`, then pass its number or id.',
  conflict: 'Read the record again with its list command, then repeat the change.',
  unreachable: 'Check that Punchlist is installed and its folder is available, then try again.',
  storageFull: 'Free some disk space, then try again.',
  failed: 'Try again; if it keeps failing, run `punchlist status`.',
  rejected: 'Run `punchlist status` to see why, then try again.',
  ambiguous: 'Pass the deal\'s number from `punchlist deals`, or its id.',
  signedOut: 'Run `punchlist login`.',
};

function fixFor(error: Failure): string {
  const reason = 'reason' in error ? error.reason : undefined;
  return (reason && FIXES[reason]) || FIXES[error.kind];
}

function failureBody(error: Failure) {
  const body: Record<string, unknown> = { code: error.kind, message: error.message, fix: fixFor(error) };
  if ('reason' in error && error.reason) body.reason = error.reason;
  if ('matches' in error && error.matches) body.matches = error.matches;
  return body;
}

/** The value a caller reads: a write carries its Undo handle, a confirmation says how to approve it. */
function dataOf(outcome: ActionOutcome): unknown {
  if (outcome.kind === 'action') return outcome.data;
  if (outcome.kind === 'command') {
    return { opId: outcome.opId, unchanged: outcome.unchanged, undo: { command: 'undo', handle: outcome.opId } };
  }
  if (outcome.kind === 'confirmation') {
    const fix = `Review what is affected, then re-run the same command with --approve ${outcome.receipt}`;
    return { ...outcome, fix };
  }
  return outcome;
}

const isPage = (data: unknown): data is { items: object[]; page: number; pages: number; total: number } =>
  typeof data === 'object' && data !== null && Array.isArray((data as { items?: unknown }).items)
  && typeof (data as { page?: unknown }).page === 'number';

const scalar = (value: unknown) => ['string', 'number', 'boolean'].includes(typeof value);

/** One record as `name=value` pairs of its plain fields, so nothing the host returned is dropped silently. */
const recordLine = (record: object) => Object.entries(record)
  .filter(([, value]) => scalar(value))
  .map(([name, value]) => `${name}=${value}`)
  .join(' ');

function textOf(data: unknown): string[] {
  if (isPage(data)) {
    return [...data.items.map(recordLine), `Page ${data.page} of ${data.pages} (${data.total} in all)`];
  }
  if (data !== null && typeof data === 'object') return [JSON.stringify(data, null, 2)];
  return [String(data)];
}

/** Render one result as the JSON envelope or as text, with the exit code for it (#1739). */
export function render(
  command: string, deal: DealLabel | null, outcome: Result<ActionOutcome>, format: Format,
): { text: string; code: number } {
  const code = !outcome.ok ? EXIT.failed
    : outcome.value.kind === 'confirmation' ? EXIT.confirm : EXIT.done;
  if (format === 'json') {
    const body = outcome.ok
      ? { ok: true, command, deal, data: dataOf(outcome.value) }
      : { ok: false, command, deal, error: failureBody(outcome.error) };
    return { text: JSON.stringify(body), code };
  }
  const head = deal ? [`Deal ${deal.number ?? '-'}: ${deal.name}`] : [];
  if (!outcome.ok) {
    const { message, fix } = failureBody(outcome.error) as { message: string; fix: string };
    return { text: [...head, message, fix].join('\n'), code };
  }
  return { text: [...head, ...textOf(dataOf(outcome.value))].join('\n'), code };
}
