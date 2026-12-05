import type { Readable, Writable } from 'node:stream';
import type { EntryDescription } from './help';
import type { ConfirmationAnswer } from '../app/actionConfirmation';
import type { ActionOutcome, CatalogRequest } from '../app/dispatchCatalog';
import type { Page } from '../domain/page';
import { fail, invalid, ok, type Result } from '../domain/result';
import { parseArgv, type Parsed } from './argv';
import { confirmHere } from './confirm';
import {
  allDeals, openedDeal, openTarget, resolveDealArg, saveOpenedDeal, type DealRow, type NumberedDeal,
} from './current';
import { commandHelp, topHelp } from './help';
import { booleanFlagNames, chooseRequest } from './input';
import { EXIT, render, type DealLabel, type Format } from './output';
import { readSecret } from './prompt';
import { indexRows, resolveWords, type TypedRow } from './resolve';

export interface CatalogClient {
  dispatch(request: CatalogRequest): Promise<Result<ActionOutcome>>;
  confirm(receipt: string, answer: ConfirmationAnswer): Promise<Result<ActionOutcome>>;
}

export interface Deps {
  argv: string[];
  home: string;
  pageSize: number;
  rows: readonly TypedRow[];
  descriptions: readonly EntryDescription[];
  /** The property names each catalog entry's typed words fill, in order. */
  positionals: Readonly<Record<string, readonly string[]>>;
  io: { stdin: Readable & { isTTY?: boolean }; stdout: Writable; stderr: Writable };
  connect(): Promise<Result<CatalogClient>>;
}

const SHORT = { c: 'continue', f: 'file', h: 'help', m: 'model', s: 'session' };
const GLOBAL_FLAGS = ['deal', 'format', 'approve'];
const DEAL_SLOTS = ['deal', 'dealId'];

interface Globals { deal?: string; approve?: string }
type Chosen = { id?: string; label: DealLabel | null; deals: NumberedDeal[] };

function usageFailure(deps: Deps, message: string, format: Format): number {
  const body = format === 'json'
    ? JSON.stringify({ ok: false, error: { code: 'usage', message, fix: 'Run `punchlist --help`.' } })
    : message;
  (format === 'json' ? deps.io.stdout : deps.io.stderr).write(`${body}\n`);
  return EXIT.usage;
}

function print(deps: Deps, label: DealLabel | null, command: string, outcome: Result<ActionOutcome>, format: Format) {
  const { text, code } = render(command, label, outcome, format);
  (outcome.ok || format === 'json' ? deps.io.stdout : deps.io.stderr).write(`${text}\n`);
  return code;
}

const flag = (parsed: Parsed, name: string) => parsed.flags.get(name)?.at(-1);

function schemaOf(deps: Deps, name: string): object | undefined {
  return deps.descriptions.find((entry) => entry.name === name)?.inputSchema;
}

/** The deal a command runs on: `--deal`, else the one `open` chose, as the id the host takes (#1739). */
async function chosenDeal(
  deps: Deps, client: CatalogClient, asked: string | undefined,
): Promise<Result<Chosen & { deals: NumberedDeal[] }>> {
  const opened = asked === undefined ? openedDeal(deps.home) : ok(undefined);
  if (!opened.ok) return opened;
  const arg = asked ?? opened.value;
  const read = async (page: number) => {
    const result = await client.dispatch({ name: 'ListDeals', input: { page } });
    if (!result.ok) return result;
    return ok((result.value as unknown as { data: Page<DealRow> }).data);
  };
  const deals = await allDeals(read);
  if (!deals.ok) return deals;
  if (arg === undefined) return ok({ label: null, deals: deals.value });
  const resolved = resolveDealArg(arg, deals.value);
  return resolved.ok ? ok({ ...resolved.value, deals: deals.value }) : resolved;
}

/** `login`: the key comes from a hidden prompt or a pipe, never an argument (#1739). */
async function login(deps: Deps, client: CatalogClient, entry: string): Promise<Result<ActionOutcome>> {
  const key = await readSecret(deps.io.stdin, deps.io.stdout, 'API key: ');
  return key.ok ? client.dispatch({ name: entry, input: { key: key.value } }) : key;
}

async function finish(
  deps: Deps, client: CatalogClient, outcome: Result<ActionOutcome>, format: Format,
): Promise<Result<ActionOutcome>> {
  const needsAnswer = outcome.ok && outcome.value.kind === 'confirmation' && format === 'text' && deps.io.stdin.isTTY;
  return needsAnswer ? confirmHere(client, outcome.value as never, deps.io.stdin, deps.io.stdout) : outcome;
}

const asPage = (deals: NumberedDeal[]): Result<ActionOutcome> =>
  ok({ kind: 'action', data: { items: deals, page: 1, pages: 1, total: deals.length } });

/** `open`: the deal later commands in this program use, saved as an id alone. */
type Opened = { label: DealLabel; outcome: Result<ActionOutcome> };

function openRow(deps: Deps, parsed: Parsed, deals: NumberedDeal[]): Opened | Result<never> {
  const target = openTarget(parsed.words[0] ?? '', deals);
  if (!target.ok) return target;
  saveOpenedDeal(deps.home, target.value.id);
  const label = { number: target.value.number, name: target.value.name, id: target.value.id };
  return { label, outcome: ok({ kind: 'action', data: { opened: label } }) };
}

async function execute(
  deps: Deps, row: TypedRow, parsed: Parsed, globals: Globals, format: Format,
  preset: Record<string, string>,
): Promise<number> {
  const connected = await deps.connect();
  if (!connected.ok) return print(deps, null, row.name, connected, format);
  const client = connected.value;
  const chosen = await chosenDeal(deps, client, globals.deal);
  if (!chosen.ok) return print(deps, null, row.name, chosen, format);
  const { label, deals } = chosen.value;
  const show = (outcome: Result<ActionOutcome>, on = label) => print(deps, on, row.name, outcome, format);
  const { approve } = globals;
  if (approve) return show(await client.confirm(approve, { kind: 'approve' }));
  if (row.name === 'login') return show(await login(deps, client, row.entries[0]), null);
  if (row.name === 'deals' && parsed.words.length === 0) return show(asPage(deals), null);
  if (row.name === 'open') {
    const opened = openRow(deps, parsed, deals);
    return 'ok' in opened ? show(opened, null) : show(opened.outcome, opened.label);
  }
  return runEntry(deps, client, row, { parsed, preset }, chosen.value, format);
}

function noDealChosen(deps: Deps, row: TypedRow, format: Format) {
  const message = 'No deal chosen: pass --deal <number or name> or run `punchlist open <deal>`.';
  return print(deps, null, row.name, fail(invalid(message)), format);
}

async function runEntry(
  deps: Deps, client: CatalogClient, row: TypedRow, typed: { parsed: Parsed; preset: Record<string, string> },
  chosen: Chosen, format: Format,
): Promise<number> {
  const { parsed, preset } = typed;
  const entries = row.entries.map((name) => ({ name, inputSchema: schemaOf(deps, name) ?? {} }));
  const dealWord = entries.some(({ name }) => deps.positionals[name]?.some((word) => DEAL_SLOTS.includes(word)));
  const scoped = entries.every(({ inputSchema }) => dealSlot(inputSchema) !== undefined);
  if (scoped && chosen.id === undefined && !dealWord) return noDealChosen(deps, row, format);
  const built = chooseRequest(entries, parsed, deps.positionals, preset, chosen.id);
  if (!built.ok) return print(deps, chosen.label, row.name, built, format);
  const { name, input } = built.value;
  let label = chosen.label;
  const word = deps.positionals[name]?.find((property) => DEAL_SLOTS.includes(property));
  if (word) {
    const resolved = resolveDealArg(String(input[word]), chosen.deals);
    if (!resolved.ok) return print(deps, null, row.name, resolved, format);
    input[word] = resolved.value.id;
    label = resolved.value.label;
  }
  const outcome = await finish(deps, client, await client.dispatch({ name, input }), format);
  return print(deps, label, row.name, outcome, format);
}

const dealSlot = (schema: object) =>
  DEAL_SLOTS.find((property) => property in ((schema as { properties?: object }).properties ?? {}));

/** The program: words and flags in, one catalog request out, the result printed with its exit code (#1739). */
export async function run(deps: Deps): Promise<number> {
  const booleans = new Set([...booleanFlagNames(deps.descriptions.map((entry) => entry.inputSchema)), 'help']);
  const parsed = parseArgv(deps.argv, { booleans, short: SHORT });
  if (!parsed.ok) return usageFailure(deps, parsed.error.message, 'text');
  const format: Format = flag(parsed.value, 'format') === 'json' ? 'json' : 'text';
  const help = parsed.value.booleans.has('help');
  if (parsed.value.words.length === 0 || parsed.value.words[0] === 'help') {
    deps.io.stdout.write(`${topHelp(deps.rows, deps.descriptions)}\n`);
    return EXIT.done;
  }
  const resolved = resolveWords(indexRows(deps.rows), parsed.value.words);
  if (!resolved.ok) return usageFailure(deps, resolved.error.message, format);
  if (help) {
    deps.io.stdout.write(`${commandHelp(resolved.value.row, deps.descriptions, deps.positionals, deps.pageSize)}\n`);
    return EXIT.done;
  }
  // the flags every command takes are read here; what is left belongs to the entry's own input
  const { words, flags } = { words: resolved.value.rest, flags: parsed.value.flags };
  const args: Parsed = {
    words,
    flags: new Map([...flags].filter(([name]) => !GLOBAL_FLAGS.includes(name))),
    booleans: new Set([...parsed.value.booleans].filter((name) => name !== 'help')),
  };
  const globals = { deal: flag(parsed.value, 'deal'), approve: flag(parsed.value, 'approve') };
  return execute(deps, resolved.value.row, args, globals, format, resolved.value.preset);
}
