import type { Readable } from 'node:stream';
import { StopHost, type HostStopOutcome } from '../app/actions/stopHost';
import type { ConfirmationAnswer } from '../app/actionConfirmation';
import type { ActionOutcome, CatalogRequest } from '../app/dispatchCatalog';
import type { HostConnection } from '../host/connect';
import type { Page } from '../domain/page';
import { entryFor, type Use } from '../app/typedNames';
import { fail, invalid, ok, rejected, type Failure, type Result } from '../domain/result';
import { resolveQuestionInput } from './questionReferences';
import { flagWord, hasScope, parseArgv, scopeFlag, type Parsed } from './argv';
import { chatWithFiles } from './chatFiles';
import { confirmHere } from './confirm';
import { choiceRefusal } from './conflictingChoices';
import { prepareFindingEdit } from './editFinding';
import {
  allDeals, openedDeal, reportSelectionRecovery, resolveDealArg, saveCliSelection,
  stableNumbers, type DealRow, type NumberedDeal,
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
import { promptSinkOf, type TextSink } from './terminal';

type TtyInput = Readable & { isTTY?: boolean };
type Output = TextSink & { isTTY?: boolean };
import { login } from './login';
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
  io: { stdin: TtyInput; stdout: Output; stderr: Output };
  connect(onSignInWait: () => void): Promise<Result<CatalogClient>>;
  stopHost?(restart: boolean): Promise<Result<HostStopOutcome>>;
}

const SHORT = { c: 'continue', f: 'file', h: 'help', m: 'model', s: 'chat' };
const GLOBAL_FLAGS = ['deal', 'format', 'approve', 'base', 'file', 'help'];
/** Deleting a deal needs a person at a terminal, and has no Undo (decisions #1739). */
const TERMINAL_ONLY = ['DeleteDeal'];

export interface Command {
  row: TypedRow;
  spelling: string;
  args: Parsed;
  preset: Record<string, string>;
  deal?: string;
  base?: number;
  /** `--file`: the path of a file the command reads. */
  file?: string;
  /** Every `--file` typed, in order: an ask may attach several. */
  files: string[];
  /** How each flag was typed, for messages. */
  typed?: Map<string, string>;
}

export interface Context extends Command {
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

/** Whether the command takes the flag: an input of one of its entries, one of its selectors, or a global flag. */
function takesFlag(deps: Deps, row: TypedRow, name: string): boolean {
  const allowed = allowedFlagNames(row.entries.map((entry) => schemaOf(deps, entry)));
  for (const selector of selectorFlags(deps, [row])) allowed.add(selector);
  return allowed.has(name) || GLOBAL_FLAGS.includes(name);
}

/** The refusal for a flag the command does not take, spelled as it was typed (`-V`, `--V`). */
function unknownFlagMessage(row: TypedRow, parsed: Parsed, name: string): string {
  return `Unknown flag ${flagWord(parsed, name)}. Run \`punchlist ${row.name} --help\` for its flags.`;
}

function unknownFlag(deps: Deps, row: TypedRow, parsed: Parsed): string | undefined {
  return [...parsed.flags.keys(), ...parsed.booleans].find((name) => !takesFlag(deps, row, name));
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
function flaggedIds(row: TypedRow, args: Parsed, positionals: Deps['positionals']): string[] {
  const names = new Set(row.entries.flatMap((entry) => (positionals[entry] ?? []).map(kebab)));
  // a flag the table itself uses to pick an entry (`--query`) is that pick, not an identifier
  for (const pick of row.by ?? []) names.delete(pick.when?.flag ?? '');
  return [...args.flags.keys()].filter((name) => names.has(name));
}

/** The entries a call may run: the table's pick for what was typed, or all of a row that has no picks (#1739). */
function pickedEntries(context: Command & { deps: Deps }): readonly string[] | string {
  const { row, args, deal } = context;
  if (autoUnresolved(row.name, args)) return ['PreviewUnresolved'];
  if (!row.by) return row.entries;
  const count = args.words.length + flaggedIds(row, args, context.deps.positionals).length;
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

/** Every flag name any command takes, a command's selectors and the global flags. */
function knownFlag(deps: Deps): (name: string) => boolean {
  const names = new Set([
    ...allowedFlagNames(deps.descriptions.map((entry) => entry.inputSchema)),
    ...selectorFlags(deps, deps.rows),
    ...GLOBAL_FLAGS,
  ]);
  return (name) => names.has(name);
}

/**
 * Flag types differ between entries (`--on` is on or off for one and a list for another), so the command is found
 * first, leniently, and the flags are then read strictly with the types of that command's entries (#1739).
 */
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
  const strict = parseArgv(deps.argv, { booleans: own, short: SHORT });
  return strict.ok ? strict : unknownToCommand(deps, found, strict.error);
}

/** A flag with no value that the typed command does not take is unknown to it, even if another command takes it. */
function unknownToCommand(deps: Deps, row: TypedRow, error: Failure): Result<Parsed> {
  if (error.kind !== 'invalid') return fail(error);
  const name = error.fields?.flag;
  if (name === undefined || takesFlag(deps, row, name)) return fail(error);
  const typed = error.fields?.typed ?? `--${name}`;
  const message = `Unknown flag ${typed}. Run \`punchlist ${row.name} --help\` for its flags.`;
  return fail({ ...error, message, fields: { ...error.fields, command: row.name } });
}

/**
 * The row the typed words name, reading flags leniently with the given booleans. A flag before the command may be a
 * boolean for one command and take a value for another, so the caller tries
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
    return report.usage('', `Unknown flag ${flagWord(parsed, unknown)}. Run \`punchlist --help\` for the commands.`);
  }
  const scoped = scopeFlag((name) => flag(parsed, name));
  if (receipt !== undefined && !asked && scoped) {
    return report.usage('', `--approve takes only the receipt: ${flagWord(parsed, scoped)} does not apply to it`);
  }
  if (receipt !== undefined && !asked) return { kind: 'approve', receipt };
  return { kind: 'topHelp' };
}

/** A selector flag given as false (`--preview=false`) is not given: it must not pick an entry. */
function withoutOffSelectors(deps: Deps, row: TypedRow, parsed: Parsed): Parsed {
  const selectors = selectorFlags(deps, [row]);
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
  if (!read.ok) {
    const named = read.error.kind === 'invalid' ? read.error.fields?.command : undefined;
    return report.usage(named ?? '', read.error);
  }
  const parsed = { ok: true as const, value: read.value };
  const given = flag(parsed.value, 'format');
  if (given !== undefined && given !== 'text' && given !== 'json') {
    return report.usage('', `--format is text or json, not "${given}"`);
  }
  const words = parsed.value.words[0] === 'help' ? parsed.value.words.slice(1) : parsed.value.words;
  const asked = parsed.value.words[0] === 'help' || parsed.value.booleans.has('help');
  const bare = withoutCommand(parsed.value, words, asked, report);
  if (bare !== undefined) return bare;
  const resolved = resolveWords(indexRows(deps.rows), words);
  if (!resolved.ok) return report.usage(words[0], resolved.error);
  const { row, spelling, rest, preset } = resolved.value;
  const stray = unknownFlag(deps, row, parsed.value);
  if (stray) return report.usage(row.name, unknownFlagMessage(row, parsed.value, stray));
  // An entry with its own `base` input takes `--base` as that input, not as a revision.
  const ownsBase = allowedFlagNames(row.entries.map((name) => schemaOf(deps, name))).has('base');
  const global = GLOBAL_FLAGS.filter((name) => !(ownsBase && name === 'base'));
  const value = withoutOffSelectors(deps, row, parsed.value);
  const args: Parsed = {
    words: rest,
    flags: new Map([...value.flags].filter(([name]) => !global.includes(name))),
    booleans: new Set([...value.booleans].filter((name) => name !== 'help')),
  };
  const base = readBase(ownsBase ? undefined : flag(value, 'base'));
  if (!base.ok) return report.usage(row.name, base.error);
  const command = {
    row,
    spelling,
    args,
    preset,
    deal: flag(value, 'deal'),
    base: base.value,
    file: flag(value, 'file'),
    files: value.flags.get('file') ?? [],
    typed: value.typed,
  };
  return { kind: asked ? 'help' : 'run', command };
}

async function readDealPage(client: CatalogClient, page: number): Promise<Result<Page<DealRow>>> {
  const result = await client.dispatch({ name: 'ListDeals', input: { page } });
  return result.ok ? ok((result.value as { data: Page<DealRow> }).data) : result;
}

async function loadDeals(client: CatalogClient, home: string): Promise<Result<NumberedDeal[]>> {
  const listed = await allDeals((page) => readDealPage(client, page));
  return listed.ok ? stableNumbers(home, listed.value) : listed;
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
  if (word === undefined || args.words.length > 1 || hasScope(context)) {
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
  const saved = saveCliSelection(deps.home, opened.id, deps.io.stderr);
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
  const { deal, deps: { home, io } } = context;
  const opened = scoped && deal === undefined ? openedDeal(home, reportSelectionRecovery(io.stderr)) : ok(undefined);
  if (!opened.ok) return opened;
  const arg = deal ?? opened.value;
  return arg === undefined ? ok({ label: null }) : resolveDealArg(arg, deals);
}

/** A person needs terminal input and a visible prompt that won't mix with JSON output. */
const terminalPrompt = ({ deps: { io }, report }: Context) =>
  io.stdin.isTTY ? promptSinkOf(io, report.format) : undefined;

async function finish(context: Context, outcome: Result<ActionOutcome>): Promise<Result<ActionOutcome>> {
  const prompt = terminalPrompt(context);
  if (!prompt || !outcome.ok || outcome.value.kind !== 'confirmation') return outcome;
  return confirmHere(context.client, outcome.value, context.deps.io.stdin, prompt);
}

/** Reuse the requested host page from the same walk that assigns stable deal numbers. */
async function showDeals(context: Context, page: number): Promise<number> {
  const { client, deps, report, row } = context;
  let shown: Page<DealRow> = { items: [], page, pages: 0, total: 0 };
  const listed = await allDeals(async (current) => {
    const result = await readDealPage(client, current);
    if (result.ok) {
      const data = result.value;
      if (current === page) shown = data;
      else if (current < page) shown = { ...data, page, items: [] };
    }
    return result;
  });
  if (!listed.ok) return report.show(row.name, null, listed);
  const stable = stableNumbers(deps.home, listed.value);
  if (!stable.ok) return report.show(row.name, null, stable);
  const numbers = new Map(stable.value.map(({ id, number }) => [id, number]));
  const items = shown.items.map((deal) => ({ number: numbers.get(deal.id), ...deal }));
  return report.show(row.name, null, ok({ kind: 'action', data: { ...shown, items } }));
}

async function runEntry(context: Context, picked: readonly string[]): Promise<number> {
  const { deps, client, report, row, args } = context;
  const entries = picked.map((name) => ({ name, inputSchema: schemaOf(deps, name) }));
  const wordOf = (name: string) => deps.positionals[name]?.find((property) => DEAL_SLOTS.includes(property));
  const dealWord = entries.some(({ name }) => wordOf(name) !== undefined);
  const scoped = entries.every(({ inputSchema }) => dealSlot(inputSchema) !== undefined);
  const needsDeal = entries.every(({ inputSchema }) => dealRequired(inputSchema));
  // An explicit all-deals question must not pick up the opened deal.
  const useOpened = scoped && !dealWord && !allDealsByDefault(row.name) && !args.booleans.has('all-deals');
  const hasDealWord = dealWord && (args.words.length > 0 || flaggedIds(row, args, deps.positionals).length > 0);
  const needsDeals = hasDealWord || useOpened || (scoped && context.deal !== undefined);
  const deals = needsDeals ? await loadDeals(client, deps.home) : ok<NumberedDeal[]>([]);
  if (!deals.ok) return report.show(row.name, null, deals);
  if (context.deal !== undefined && !scoped && !dealWord) {
    return report.usage(row.name, `${row.name} takes no deal: drop --deal`);
  }
  const chosen = chosenDeal(context, deals.value, useOpened);
  if (!chosen.ok) return report.show(row.name, null, chosen);
  if (needsDeal && !dealWord && chosen.value.id === undefined) {
    return report.usage(row.name, 'No deal chosen: pass --deal <number or name> or run `punchlist open <deal>`.');
  }
  const schemas = entries.map(({ inputSchema }) => inputSchema);
  const typed = withFilePath(withoutSelectors(deps, row, args), context.file, schemas);
  const built = chooseRequest(entries, typed, deps.positionals, context.preset, chosen.value.id);
  if (!built.ok) return report.usage(row.name, built.error);
  const { name, input } = built.value;
  let shown = chosen.value.label;
  const word = wordOf(name);
  if (word) {
    const resolved = resolveDealArg(String(input[word]), deals.value);
    if (!resolved.ok) return report.show(row.name, null, resolved);
    input[word] = resolved.value.id;
    shown = resolved.value.label;
  }
  return sendRequest(context, { name, input }, shown);
}

/** The last step: refuse a terminal-only action with no terminal, send, and print with deal numbers (#1739). */
async function sendRequest(
  context: Context, { name, input }: { name: string; input: Record<string, unknown> },
  shown: DealLabel | null,
): Promise<number> {
  const { client, report, row, deps } = context;
  if (TERMINAL_ONLY.includes(name) && !terminalPrompt(context)) {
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
  const page = Number(input.page ?? 1);
  if (name === 'ListDeals' && request.base === undefined && Number.isInteger(page) && page > 0) {
    return showDeals(context, page);
  }
  const prepared = await prepareFindingEdit(client, withFile, report, row.name, shown);
  if (typeof prepared === 'number') return prepared;
  const dispatched = autoUnresolved(row.name, context.args)
    ? await dispatchUnresolved(client, prepared) : await client.dispatch(prepared);
  const sent = await finish(context, dispatched);
  return report.show(row.name, shown, sent, { undoable: !TERMINAL_ONLY.includes(name) });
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
  const input = request.input as Record<string, unknown>;
  const typedPath = typeof input.path === 'string' ? input.path : undefined;
  const conflict = fileConflict(typedFile, typedPath);
  if (conflict) return report.usage(row.name, conflict);
  const file = typedFile ?? typedPath;
  const takesPath = 'path' in (propertiesOf(schemaOf(context.deps, request.name)));
  const candidate = takesPath && file !== undefined ? { ...input, path: file } : input;
  if (!hostedIntakeRequired({ name: request.name, input: candidate, fileGrant: 'staging' })) {
    if (typedFile === undefined) return request;
    return report.usage(row.name, `${row.name} reads no file: drop ${flagWord(context, 'file')}`);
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
  const picked = pickedEntries({ ...command, deps });
  if (typeof picked === 'string') return report.usage(command.row.name, picked);
  const { row, args } = command;
  const ids = [...args.words, ...flaggedIds(row, args, deps.positionals).map((name) => flagWord(command, name))];
  const booleans = booleanFlagNames(row.entries.map((name) => schemaOf(deps, name)));
  const entry = picked.length === 1 ? picked[0] : '';
  const conflict = choiceRefusal(command, ids, booleans, entry, schemaOf(deps, entry), deps.positionals[entry] ?? []);
  if (conflict) return report.usage(command.row.name, conflict);
  if (command.row.entries.includes(StopHost.name)) {
    return runStopHost(command, report, schemaOf(deps, StopHost.name), deps.stopHost);
  }
  const connected = await deps.connect(report.signInWait);
  if (!connected.ok) return report.show(command.row.name, null, connected);
  const context: Context = { ...command, deps, report, client: connected.value };
  const given = hasScope(command);
  const loginSwitches = [...args.booleans].filter((name) => !['sso', 'callback', 'status', 'logout'].includes(name));
  if (command.row.name === 'login' && (args.words.length + args.flags.size + loginSwitches.length > 0 || given)) {
    return report.usage('login', 'Pass the key or sign-in address through the prompt or stdin, not as an argument.');
  }
  if (command.row.name === 'login') return login(context);
  if (command.row.name === 'open') return openDeal(context);
  return runEntry(context, picked);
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
    const { row, spelling } = understood.command;
    deps.io.stdout.write(`${commandHelp(row, deps.descriptions, deps.positionals, deps.pageSize, spelling)}\n`);
    return EXIT.done;
  }
  if (understood.kind === 'approve') return approve(deps, understood.receipt, report);
  return execute(deps, understood.command, report);
}
