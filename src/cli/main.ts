import type { Readable } from 'node:stream';
import { StopHost, type HostStopOutcome } from '../app/actions/stopHost';
import type { ConfirmationAnswer, ConfirmationPreview } from '../app/actionConfirmation';
import type { ActionOutcome, CatalogRequest } from '../app/dispatchCatalog';
import type { HostConnection } from '../host/connect';
import type { Page } from '../domain/page';
import { entryFor, type Use } from '../app/typedNames';
import { fail, invalid, ok, rejected, type Result } from '../domain/result';
import { resolveQuestionInput } from './questionReferences';
import { parseArgv, type Parsed } from './argv';
import { chatWithFiles } from './chatFiles';
import { confirmHere } from './confirm';
import { findingEditCliSchema, prepareFindingEdit } from './editFinding';
import {
  allDeals, openedDeal, resolveDealArg, saveOpenedDeal, stableNumbers, type DealRow, type NumberedDeal,
} from './current';
import { commandHelp, topHelp, type EntryDescription } from './help';
import { resolveFolderInput, type PathStyle } from './folderPaths';
import {
  allowedFlagNames, booleanFlagNames, chooseRequest, DEAL_SLOTS, dealRequired, fileConflict, kebab,
  propertiesOf, withFilePath,
} from './input';
import { stageFileAtPath } from '../host/stageFile';
import { hostedIntakeRequired } from '../app/intakeFile';
import { EXIT, type DealLabel } from './output';
import { runStopHost } from './stopHost';
import type { TextSink } from './terminal';
import { readSecret } from './prompt';
import { reporter, wantsJson, type Reporter } from './report';
import { indexRows, resolveWords, type TypedRow } from './resolve';
import { autoUnresolved, dispatchUnresolved } from './unresolved';

export interface CatalogClient {
  dispatch(request: CatalogRequest): Promise<Result<ActionOutcome>>;
  /** Send file bytes to the host for one request: the grant goes back with it as `fileGrant`. */
  stageFile: HostConnection['catalog']['stageFile'];
  confirm(receipt: string, answer: ConfirmationAnswer): Promise<Result<ActionOutcome>>;
}

interface Deps {
  argv: string[];
  home: string;
  cwd?: string;
  pathStyle?: PathStyle;
  pageSize: number;
  rows: readonly TypedRow[];
  descriptions: readonly EntryDescription[];
  /** The property names each catalog entry's typed words fill, in order. */
  positionals: Readonly<Record<string, readonly string[]>>;
  io: { stdin: Readable & { isTTY?: boolean }; stdout: TextSink; stderr: TextSink };
  connect(onSignInWait: () => void): Promise<Result<CatalogClient>>;
  stopHost?(restart: boolean): Promise<Result<HostStopOutcome>>;
}

const SHORT = { c: 'continue', f: 'file', h: 'help', m: 'model', s: 'chat' };
const GLOBAL_FLAGS = ['deal', 'format', 'approve', 'base', 'file', 'help'];
/** Deleting a deal needs a person at a terminal, and has no Undo (decisions #1739). */
const TERMINAL_ONLY = ['DeleteDeal'];

export interface Command {
  row: TypedRow;
  args: Parsed;
  preset: Record<string, string>;
  deal?: string;
  base?: number;
  /** `--file`: the path of a file the command reads. */
  file?: string;
  /** Every `--file` typed, in order: an ask may attach several. */
  files: string[];
}

interface Context extends Command {
  deps: Deps;
  report: Reporter;
  client: CatalogClient;
}

const flag = (parsed: Parsed, name: string) => parsed.flags.get(name)?.at(-1);
const schemaOf = (deps: Deps, name: string): object =>
  deps.descriptions.find((entry) => entry.name === name)?.inputSchema ?? {};
const dealSlot = (schema: object) => DEAL_SLOTS.find((property) => property in propertiesOf(schema));
const label = ({ number, name, id }: NumberedDeal): DealLabel => ({ number, name, id });

/** Flags that only choose which entry runs (`--preview`): in the table's picks, not a property of any entry. */
function selectorFlags(deps: Deps, rows: readonly TypedRow[]): Set<string> {
  const names = new Set<string>();
  for (const row of rows) {
    // a flag is a selector only if none of its own row's entries takes it as an input
    const own = allowedFlagNames(row.entries.map((entry) => schemaOf(deps, entry)));
    for (const pick of row.by ?? []) {
      const flag = pick.when?.flag;
      if (flag && !own.has(flag) && !GLOBAL_FLAGS.includes(flag)) names.add(flag);
    }
  }
  return names;
}

function unknownFlag(deps: Deps, row: TypedRow, parsed: Parsed): string | undefined {
  const allowed = allowedFlagNames(row.entries.map((name) => schemaOf(deps, name)));
  for (const name of selectorFlags(deps, [row])) allowed.add(name);
  const typed = [...parsed.flags.keys(), ...parsed.booleans];
  return typed.find((name) => !allowed.has(name) && !GLOBAL_FLAGS.includes(name));
}

type Understood =
  | { kind: 'topHelp' }
  | { kind: 'approve'; receipt: string }
  | { kind: 'help' | 'run'; command: Command };

/** `--base` is the revision a read returned, so a write is refused if the record changed since (#1739). */
function readBase(text: string | undefined): Result<number | undefined> {
  if (text === undefined) return ok(undefined);
  return /^\d+$/.test(text) ? ok(Number(text)) : fail(invalid(`--base needs the rev a read returned, not "${text}"`));
}

/** Identifiers typed as flags (`--question 12`) count as the words that would fill them, picking a get (#1739). */
function flaggedIds(row: TypedRow, args: Parsed, positionals: Deps['positionals']): number {
  const names = new Set(row.entries.flatMap((entry) => (positionals[entry] ?? []).map(kebab)));
  // a flag the table itself uses to pick an entry (`--query`) is that pick, not an identifier
  for (const pick of row.by ?? []) names.delete(pick.when?.flag ?? '');
  return [...args.flags.keys()].filter((name) => names.has(name)).length;
}

/** The entries a call may run: the table's pick for what was typed, or all of a row that has no picks (#1739). */
function pickedEntries(context: Context): readonly string[] | string {
  const { row, args, deal } = context;
  if (autoUnresolved(row.name, args)) return ['PreviewUnresolved'];
  if (!row.by) return row.entries;
  const count = args.words.length + flaggedIds(row, args, context.deps.positionals);
  // `--deal` is a global flag, yet it is also what picks a deal's status over the app's
  const flags = [...args.flags.keys(), ...args.booleans, ...(deal === undefined ? [] : ['deal'])];
  const use: Use = { ids: count === 0 ? 'none' : count === 1 ? 'one' : 'many', flags };
  const entry = entryFor({ ...row, by: row.by }, use);
  return entry ? [entry] : `${row.name} does not take that combination of words and flags`;
}

/** A flag typed with no command is a mistake unless it is one every command takes. */
function strayWithoutCommand(parsed: Parsed): string | undefined {
  const names = [...parsed.flags.keys(), ...parsed.booleans].filter((name) => !GLOBAL_FLAGS.includes(name));
  return names[0];
}

/**
 * Flag types differ between entries (`--on` is on or off for one and a list for another), so the command is found
 * first, leniently, and the flags are then read strictly with the types of that command's entries (#1739).
 */
/** Every flag name any command takes, a command's selectors and the global flags (#2036). */
function knownFlag(deps: Deps): (name: string) => boolean {
  const names = new Set([
    ...allowedFlagNames(deps.descriptions.map((entry) => entry.inputSchema)),
    ...selectorFlags(deps, deps.rows),
    ...GLOBAL_FLAGS,
  ]);
  return (name) => names.has(name);
}

function parseFor(deps: Deps): Result<Parsed> {
  const known = knownFlag(deps);
  const everyBoolean = new Set([
    ...booleanFlagNames(deps.descriptions.map((entry) => entry.inputSchema)),
    ...selectorFlags(deps, deps.rows),
    'help',
  ]);
  const found = findRow(deps, everyBoolean) ?? findRow(deps, new Set(['help']));
  if (!found) return parseArgv(deps.argv, { booleans: everyBoolean, short: SHORT, known });
  const own = new Set([
    ...booleanFlagNames(found.entries.map((name) => schemaOf(deps, name))),
    ...selectorFlags(deps, [found]),
    'help',
  ]);
  return parseArgv(deps.argv, { booleans: own, short: SHORT, known });
}

/**
 * The row the typed words name, reading flags leniently with the given booleans. A flag before the command may be a
 * boolean for one command and a valued filter for another (`--reviewed yes export findings`), so the caller tries
 * the booleans of every command first and then none (#1739).
 */
function findRow(deps: Deps, booleans: ReadonlySet<string>): TypedRow | undefined {
  const first = parseArgv(deps.argv, { booleans, short: SHORT, lenient: true });
  if (!first.ok) return undefined;
  const words = first.value.words.filter((word) => word !== 'help');
  const found = resolveWords(indexRows(deps.rows), words);
  return found.ok ? found.value.row : undefined;
}

/** What typing no command, or a receipt with a command, means; undefined when a command was typed (#1739). */
function withoutCommand(
  parsed: Parsed, words: string[], asked: boolean, report: Reporter,
): Understood | number | undefined {
  const receipt = flag(parsed, 'approve');
  if (words.length > 0) {
    return receipt === undefined ? undefined
      : report.usage(words[0], '--approve takes only the receipt: run `punchlist --approve <receipt>`');
  }
  const unknown = strayWithoutCommand(parsed);
  if (!asked && unknown) {
    return report.usage('', `Unknown flag --${unknown}. Run \`punchlist --help\` for the commands.`);
  }
  const scoped = ['deal', 'base', 'file'].find((name) => flag(parsed, name) !== undefined);
  if (receipt !== undefined && !asked && scoped) {
    return report.usage('', `--approve takes only the receipt: --${scoped} does not apply to it`);
  }
  if (receipt !== undefined && !asked) return { kind: 'approve', receipt };
  return { kind: 'topHelp' };
}

/** A selector flag given as false (`--preview=false`) is not given: it must not pick an entry. */
function withoutOffSelectors(deps: Deps, parsed: Parsed): Parsed {
  const selectors = selectorFlags(deps, deps.rows);
  const off = ([name, values]: [string, string[]]) => selectors.has(name) && values.at(-1) === 'false';
  const flags = new Map([...parsed.flags].filter((entry) => !off(entry)));
  return { ...parsed, flags };
}

/** Decision (#1739): `usage` without --deal reads every deal's runs, so the opened deal does not narrow it. */
function allDealsByDefault(command: string): boolean {
  return command === 'usage';
}

/** Understand the typed words and flags before anything is sent: a mistake is a usage error, never ignored. */
function understand(deps: Deps, report: Reporter): Understood | number {
  const read = parseFor(deps);
  if (!read.ok) return report.usage('', read.error.message);
  const parsed = { ok: true as const, value: withoutOffSelectors(deps, read.value) };
  const given = flag(parsed.value, 'format');
  if (given !== undefined && given !== 'text' && given !== 'json') {
    return report.usage('', `--format is text or json, not "${given}"`);
  }
  const words = parsed.value.words[0] === 'help' ? parsed.value.words.slice(1) : parsed.value.words;
  const asked = parsed.value.words[0] === 'help' || parsed.value.booleans.has('help');
  const bare = withoutCommand(parsed.value, words, asked, report);
  if (bare !== undefined) return bare;
  const resolved = resolveWords(indexRows(deps.rows), words);
  if (!resolved.ok) return report.usage(words[0], resolved.error.message);
  const { row, rest, preset } = resolved.value;
  const stray = unknownFlag(deps, row, parsed.value);
  if (stray) {
    return report.usage(row.name, `Unknown flag --${stray}. Run \`punchlist ${row.name} --help\` for its flags.`);
  }
  // An entry with its own `base` input takes `--base` as that input, not as a revision.
  const ownsBase = allowedFlagNames(row.entries.map((name) => schemaOf(deps, name))).has('base');
  const global = GLOBAL_FLAGS.filter((name) => !(ownsBase && name === 'base'));
  const args: Parsed = {
    words: rest,
    flags: new Map([...parsed.value.flags].filter(([name]) => !global.includes(name))),
    booleans: new Set([...parsed.value.booleans].filter((name) => name !== 'help')),
  };
  const { value } = parsed;
  const base = readBase(ownsBase ? undefined : flag(value, 'base'));
  if (!base.ok) return report.usage(row.name, base.error.message);
  const command = {
    row,
    args,
    preset,
    deal: flag(value, 'deal'),
    base: base.value,
    file: flag(value, 'file'),
    files: value.flags.get('file') ?? [],
  };
  return { kind: asked ? 'help' : 'run', command };
}

async function loadDeals(client: CatalogClient, home: string): Promise<Result<NumberedDeal[]>> {
  const listed = await allDeals(async (page) => {
    const result = await client.dispatch({ name: 'ListDeals', input: { page } });
    return result.ok ? ok((result.value as unknown as { data: Page<DealRow> }).data) : result;
  });
  return listed.ok ? stableNumbers(home, listed.value) : listed;
}

/** `login`: the key, or the pasted sign-in address, comes from a hidden prompt or a pipe, never an argument (#1739). */
async function login(context: Context): Promise<number> {
  const { client, report, row, args } = context;
  const sso = args.booleans.has('sso');
  const callback = args.booleans.has('callback');
  const status = args.booleans.has('status');
  const logout = args.booleans.has('logout');
  if ([sso, callback, status, logout].filter(Boolean).length > 1) {
    return report.usage(row.name, 'Use one of --sso, --callback, --status or --logout.');
  }
  if (logout) {
    const result = await client.dispatch({ name: row.entries[0], input: { logout: true } });
    return report.show(row.name, null, result);
  }
  if (sso) return startAccountSignIn(context);
  if (callback) return submitSignInSecret(context, true);
  const result = await client.dispatch({ name: row.entries[0], input: { status: true } });
  if (status || !result.ok) return report.show(row.name, null, result);
  const methods = result.value.kind === 'action' ? result.value.data as { apiKey?: unknown; sso?: unknown } : undefined;
  if (methods?.apiKey === true) return submitSignInSecret(context, false);
  if (methods?.apiKey !== false || typeof methods.sso !== 'boolean') return report.show(row.name, null, result);
  if (methods.sso) return startAccountSignIn(context);
  return report.show(row.name, null, fail(invalid('No sign-in method is available.')));
}

async function submitSignInSecret({ deps, client, report, row }: Context, callback: boolean): Promise<number> {
  const label = callback ? 'Sign-in address: ' : 'API key: ';
  const secret = await readSecret(deps.io.stdin, deps.io.stderr, label);
  if (!secret.ok) return report.show(row.name, null, secret);
  const input = callback ? { callback: secret.value } : { key: secret.value };
  const result = await client.dispatch({ name: row.entries[0], input });
  if (result.ok) return report.show(row.name, null, result);
  const hide = (text: string) => text.split(secret.value).join('***');
  const scrubbed = {
    ...result.error,
    message: hide(result.error.message),
    ...('cause' in result.error && result.error.cause ? { cause: hide(result.error.cause) } : {}),
  };
  return report.show(row.name, null, fail(scrubbed));
}

/** `login --sso`: starts the account sign-in; the link is in the result, the next step is said on stderr (#1739). */
async function startAccountSignIn(context: Context): Promise<number> {
  const { deps, client, report, row } = context;
  const result = await client.dispatch({ name: row.entries[0], input: { sso: true } });
  const link = result.ok ? (result.value as { data?: { link?: unknown } }).data?.link : undefined;
  if (typeof link === 'string') {
    deps.io.stderr.write('Open the link, approve, then run `punchlist login --callback` and paste the address.\n');
  }
  return report.show(row.name, null, result);
}

/** The deal a list number names; or the exit code of a refusal. */
async function dealByNumber(context: Context, word: string): Promise<NumberedDeal | number> {
  const { client, report, deps, row } = context;
  const deals = await loadDeals(client, deps.home);
  if (!deals.ok) return report.show(row.name, null, deals);
  const found = resolveDealArg(word, deals.value);
  if (!found.ok) return report.show(row.name, null, found);
  const deal = deals.value.find((candidate) => candidate.id === found.value.id);
  return deal ?? report.usage(row.name, 'That deal is not in `punchlist deals`.');
}

/** `open`: a list number, or a name or id the host resolves, then saved as the deal later commands use. */
async function openDeal(context: Context): Promise<number> {
  const { client, report, args, deps, row } = context;
  const word = args.words[0];
  if (word === undefined || args.words.length > 1 || [context.deal, context.base, context.file].some(Boolean)) {
    return report.usage(row.name, 'Name the deal: `punchlist open <number or name>`.');
  }
  let opened: NumberedDeal | { id: string; name: string } | undefined;
  if (/^\d+$/.test(word)) {
    const byNumber = await dealByNumber(context, word);
    if (typeof byNumber === 'number') return byNumber;
    opened = byNumber;
  } else {
    const found = await client.dispatch({ name: 'GetDeal', input: { deal: word } });
    if (!found.ok) return report.show(row.name, null, found);
    opened = (found.value as unknown as { data: { id: string; name: string } }).data;
  }
  const saved = saveOpenedDeal(deps.home, opened.id);
  if (!saved.ok) return report.show(row.name, null, saved);
  const shown = 'number' in opened ? label(opened) : { name: opened.name, id: opened.id };
  return report.show(row.name, shown, ok({ kind: 'action', data: { opened: shown } }));
}

const staleFix = 'Run the command again without --approve to get a new receipt.';

async function approve(deps: Deps, receipt: string, report: Reporter): Promise<number> {
  const connected = await deps.connect(report.signInWait);
  if (!connected.ok) return report.show('approve', null, connected);
  const result = await connected.value.confirm(receipt, { kind: 'approve' });
  const gone = !result.ok && result.error.kind === 'notFound';
  return report.show('approve', null, result, gone ? { fix: staleFix } : undefined);
}

/** The deal a command runs on: `--deal`, else the one `open` chose; a number is a place in `deals` (#1739). */
function chosenDeal(
  context: Context, deals: readonly NumberedDeal[], scoped: boolean,
): Result<{ id?: string; label: DealLabel | null }> {
  const { deal, deps } = context;
  const opened = scoped && deal === undefined ? openedDeal(deps.home) : ok(undefined);
  if (!opened.ok) return opened;
  const arg = deal ?? opened.value;
  if (arg === undefined) return ok({ label: null });
  return resolveDealArg(arg, deals);
}

const interactive = (context: Context) => Boolean(context.deps.io.stdin.isTTY) && context.report.format === 'text';

async function finish(context: Context, outcome: Result<ActionOutcome>): Promise<Result<ActionOutcome>> {
  if (!outcome.ok || outcome.value.kind !== 'confirmation' || !interactive(context)) return outcome;
  const { client, deps } = context;
  return confirmHere(client, outcome.value as ConfirmationPreview, deps.io.stdin, deps.io.stderr);
}

/** Each deal in a page of `deals` carries its number in the whole list, so it can be typed as `--deal <number>`. */
function numbered(outcome: Result<ActionOutcome>, deals: readonly NumberedDeal[]): Result<ActionOutcome> {
  if (!outcome.ok || outcome.value.kind !== 'action') return outcome;
  const data = outcome.value.data as Page<DealRow>;
  const items = data.items.map((row) => ({ number: deals.find((deal) => deal.id === row.id)?.number, ...row }));
  return ok({ kind: 'action', data: { ...data, items } });
}

async function runEntry(context: Context): Promise<number> {
  const { deps, client, report, row, args } = context;
  const picked = pickedEntries(context);
  if (typeof picked === 'string') return report.usage(row.name, picked);
  const entries = picked.map((name) => ({ name, inputSchema: findingEditCliSchema(name, schemaOf(deps, name)) }));
  const wordOf = (name: string) => deps.positionals[name]?.find((property) => DEAL_SLOTS.includes(property));
  const dealWord = entries.some(({ name }) => wordOf(name) !== undefined);
  const scoped = entries.every(({ inputSchema }) => dealSlot(inputSchema) !== undefined);
  const needsDeal = entries.every(({ inputSchema }) => dealRequired(inputSchema));
  const needsDeals = scoped || dealWord || row.name === 'deals';
  const deals = needsDeals ? await loadDeals(client, deps.home) : ok<NumberedDeal[]>([]);
  if (!deals.ok) return report.show(row.name, null, deals);
  if (context.deal !== undefined && !scoped && !dealWord) {
    return report.usage(row.name, `${row.name} takes no deal: drop --deal`);
  }
  // an explicit all-deals question must not pick up the opened deal
  const useOpened = scoped && !dealWord && !allDealsByDefault(row.name) && !args.booleans.has('all-deals');
  const chosen = chosenDeal(context, deals.value, useOpened);
  if (!chosen.ok) return report.show(row.name, null, chosen);
  if (needsDeal && !dealWord && chosen.value.id === undefined) {
    return report.usage(row.name, 'No deal chosen: pass --deal <number or name> or run `punchlist open <deal>`.');
  }
  const schemas = entries.map(({ inputSchema }) => inputSchema);
  const typed = withFilePath(withoutSelectors(deps, row, args), context.file, schemas);
  const built = chooseRequest(entries, typed, deps.positionals, context.preset, chosen.value.id);
  if (!built.ok) return report.usage(row.name, built.error.message);
  const { name, input } = built.value;
  let shown = chosen.value.label;
  const word = wordOf(name);
  if (word) {
    const resolved = resolveDealArg(String(input[word]), deals.value);
    if (!resolved.ok) return report.show(row.name, null, resolved);
    input[word] = resolved.value.id;
    shown = resolved.value.label;
  }
  return sendRequest(context, { name, input }, shown, deals.value);
}

/** The last step: refuse a terminal-only action with no terminal, send, and print with deal numbers (#1739). */
async function sendRequest(
  context: Context, { name, input }: { name: string; input: Record<string, unknown> },
  shown: DealLabel | null, deals: readonly NumberedDeal[],
): Promise<number> {
  const { client, report, row, deps } = context;
  if (TERMINAL_ONLY.includes(name) && !interactive(context)) {
    const message = 'Deleting a deal needs you at a terminal: run this command there and type the deal\'s name.';
    return report.show(row.name, shown, fail(rejected(message)));
  }
  const resolved = resolveFolderInput(name, input, deps.cwd, deps.pathStyle);
  if (!resolved.ok) return report.inputFailure(row.name, shown, resolved.error);
  const questions = await resolveQuestionInput((request) => client.dispatch(request), name, resolved.value);
  if (!questions.ok) return report.show(row.name, shown, questions);
  const request: CatalogRequest = { name, input: questions.value };
  if (deps.descriptions.some((entry) => entry.name === name && entry.kind === 'action')) {
    request.includeActionPaths = true;
  }
  if (context.base !== undefined) request.base = context.base;
  const withFile = await attachFile(context, request);
  if (typeof withFile === 'number') return withFile;
  const prepared = await prepareFindingEdit(client, withFile, report, row.name, shown);
  if (typeof prepared === 'number') return prepared;
  const dispatched = autoUnresolved(row.name, context.args)
    ? await dispatchUnresolved(client, prepared) : await client.dispatch(prepared);
  const sent = await finish(context, dispatched);
  const outcome = name === 'ListDeals' ? numbered(sent, deals) : sent;
  return report.show(row.name, shown, outcome, { undoable: !TERMINAL_ONLY.includes(name) });
}

/**
 * Decision (#1739): a file a command reads is typed as `--file <path>` (or its own `--path`) and read by this
 * program; the host takes the bytes through a one-use grant, so the path never has to exist where the host runs.
 */
async function attachFile(context: Context, request: CatalogRequest): Promise<CatalogRequest | number> {
  const { report, row, client, file: typedFile } = context;
  if (request.name === 'Chat' && context.files.length > 0) {
    const chat = await chatWithFiles(client, request, context.files);
    return chat.ok ? chat.value : report.show(row.name, null, chat);
  }
  if (context.files.length > 1) return report.usage(row.name, `${row.name} reads one file: give one --file`);
  const input = request.input as Record<string, unknown>;
  const typedPath = typeof input.path === 'string' ? input.path : undefined;
  const conflict = fileConflict(typedFile, typedPath);
  if (conflict) return report.usage(row.name, conflict);
  const file = typedFile ?? typedPath;
  const takesPath = 'path' in (propertiesOf(schemaOf(context.deps, request.name)));
  const candidate = takesPath && file !== undefined ? { ...input, path: file } : input;
  if (!hostedIntakeRequired({ name: request.name, input: candidate, fileGrant: 'staging' })) {
    return typedFile === undefined ? request : report.usage(row.name, `${row.name} reads no file: drop --file`);
  }
  if (file === undefined) return report.usage(row.name, `${row.name} reads a file: pass --file <path>`);
  const staged = await stageFileAtPath({ catalog: client }, file);
  if (!staged.ok) return report.show(row.name, null, staged);
  return { ...request, input: candidate, fileGrant: staged.value.fileGrant };
}

/** Flags that only choose the entry are not input for it. */
function withoutSelectors(deps: Deps, row: TypedRow, args: Parsed): Parsed {
  const selectors = selectorFlags(deps, [row]);
  return { ...args, booleans: new Set([...args.booleans].filter((name) => !selectors.has(name))) };
}

async function execute(deps: Deps, command: Command, report: Reporter): Promise<number> {
  if (command.row.entries.includes(StopHost.name)) {
    return runStopHost(command, report, schemaOf(deps, StopHost.name), deps.stopHost);
  }
  const connected = await deps.connect(report.signInWait);
  if (!connected.ok) return report.show(command.row.name, null, connected);
  const context: Context = { ...command, deps, report, client: connected.value };
  const { args } = command;
  const given = [command.deal, command.base, command.file].some((value) => value !== undefined);
  const loginSwitches = [...args.booleans].filter((name) => !['sso', 'callback', 'status', 'logout'].includes(name));
  if (command.row.name === 'login' && (args.words.length + args.flags.size + loginSwitches.length > 0 || given)) {
    return report.usage('login', 'Pass the key or sign-in address through the prompt or stdin, not as an argument.');
  }
  if (command.row.name === 'login') return login(context);
  if (command.row.name === 'open') return openDeal(context);
  return runEntry(context);
}

/** The program: words and flags in, one catalog request out, the result printed with its exit code (#1739). */
export async function run(deps: Deps): Promise<number> {
  const report = reporter(deps.io, wantsJson(deps.argv) ? 'json' : 'text');
  const understood = understand(deps, report);
  if (typeof understood === 'number') return understood;
  if (understood.kind === 'topHelp') {
    deps.io.stdout.write(`${topHelp(deps.rows, deps.descriptions)}\n`);
    return EXIT.done;
  }
  if (understood.kind === 'help') {
    const { row } = understood.command;
    deps.io.stdout.write(`${commandHelp(row, deps.descriptions, deps.positionals, deps.pageSize)}\n`);
    return EXIT.done;
  }
  if (understood.kind === 'approve') return approve(deps, understood.receipt, report);
  return execute(deps, understood.command, report);
}
