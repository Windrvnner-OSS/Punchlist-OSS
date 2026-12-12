import type { CatalogDescription } from '../app/catalog';

/** What the runner needs of a catalog description: the host's `mcp` mark is not its concern. */
export type EntryDescription = Pick<CatalogDescription, 'name' | 'description' | 'inputSchema'>
  & Partial<Pick<CatalogDescription, 'kind'>>;
import {
  allowedFlagNames, isSecretSwitch, kebab, propertiesOf, requiredProperties, spellingInput,
  typeOfProperty, type Property,
} from './input';
import { jsonShape, takesJson } from './jsonShape';
import { EXIT } from './output';
import type { TypedName } from '../app/typedNames';
import { presetOf, type TypedRow } from './resolve';

type TablePick = NonNullable<TypedName['by']>[number];

type Positionals = Readonly<Record<string, readonly string[]>>;


/** Commands the program runs itself, with no catalog entry of their own. */
const LOCAL: readonly (readonly [name: string, usage: string, text: string])[] = [
  ['open', 'open <deal>', 'Use a deal, by its number from `deals` or its name, for the commands that follow'],
  ['help', 'help [command]', 'Show this help, or the help for one command'],
];

const GLOBALS = [
  ['--deal <number or exact name>', 'Use this deal for one command; `open` sets the deal for later commands'],
  ['--format <text|json>', 'Print readable text (default) or JSON as {ok, command, deal, data}'],
  ['--approve <receipt>', 'Approve a big action the last run described, using the receipt it printed'],
  ['--base <rev>', 'Refuse an edit if the record changed since a read returned this rev'],
  ['--file <path>', 'The file a command reads (a checklist, a Q&A log, a document); -f is the short form'],
  ['--help', 'Show this help'],
];

const EXIT_LINE = `Exit codes: ${EXIT.done} done, ${EXIT.failed} refused or failed, `
  + `${EXIT.usage} used wrongly, ${EXIT.confirm} waiting for --approve.`;

function flagLabel(property: string, schema: Property): string {
  const type = typeOfProperty(schema);
  const name = `--${kebab(property)}`;
  if (type === 'boolean' || isSecretSwitch(property)) return name;
  if (takesJson(schema)) return `${name} <JSON>`;
  return `${name} <${type === 'integer' || type === 'number' ? 'number' : 'text'}>`;
}

const columns = (pairs: string[][]) => {
  if (pairs.length === 0) return [];
  const width = Math.max(...pairs.map(([label]) => label.length)) + 2;
  return pairs.map(([label, text]) => `  ${label.padEnd(width)}${text}`);
};

/** The top-level help: each command once with its alias, and the flags every command takes. */
export function topHelp(rows: readonly TypedRow[], descriptions: readonly EntryDescription[]): string {
  const described = new Map(descriptions.map((entry) => [entry.name, entry.description]));
  const catalogRows = rows.filter((row) => !row.planned && row.entries.length > 0);
  const shown = catalogRows.map((row) => {
    const label = row.aliases.length ? `${row.name} (${row.aliases[0]})` : row.name;
    return [label, described.get(row.entries[0]) ?? ''];
  });
  const lines = [...shown, ...LOCAL.map(([, usage, text]) => [usage, text])];
  return [
    'Usage: punchlist <command> [arguments] [flags]',
    '',
    'Commands:',
    ...columns(lines),
    '',
    'Flags for every command:',
    ...columns(GLOBALS),
    '',
    'Run `punchlist --version` to print the installed CLI version.',
    '',
    'For a list of strings, repeat a flag once per value or give positional words where shown.',
    EXIT_LINE,
    'Run `punchlist <command> --help` for one command.',
  ].join('\n');
}

/** A union's branches are alternative ways to use the same entry, each with its own required flags. */
function usageGroups(group: readonly EntryDescription[]): readonly (readonly EntryDescription[])[] {
  if (group.length !== 1) return [group];
  const [entry] = group;
  const { anyOf } = entry.inputSchema as Property;
  return anyOf?.map((inputSchema) => [{ ...entry, inputSchema }]) ?? [group];
}

function entryUsage(
  row: TypedRow, group: readonly EntryDescription[], positionals: Positionals, selector?: string,
): string {
  const all = group.flatMap(({ name, inputSchema }) =>
    (positionals[name] ?? []).filter((property) => property in propertiesOf(inputSchema)));
  // A property flag (for example --query) chooses this entry without any of the usual positionals.
  const byProperty = selector !== undefined && flagsOf(group, []).has(selector);
  const words = byProperty ? [] : [...new Set(all)];
  const own = flagsOf(group, words);
  const chosen = selector && !own.has(selector) ? [`--${selector}`] : [];
  const required = group.map(({ inputSchema }) => requiredProperties(inputSchema));
  const needs = (name: string) => name === selector || required.every((names) => names.includes(name));
  const typed = words.map((word) => needs(word) ? `<${word}>` : `[${word}]`);
  const flags = [...own].map(([name, property]) => {
    const label = flagLabel(name, property);
    return needs(name) ? label : `[${label}]`;
  });
  return ['punchlist', row.name, ...chosen, ...typed, ...flags].join(' ');
}

/** One usage line per entry a call can run (the table's picks), each with the words and flags of that entry. */
function usageLines(row: TypedRow, entries: readonly EntryDescription[], positionals: Positionals): string[] {
  const picks = row.by ? uniquePicks(row.by) : [{ entry: '' } as TablePick];
  const lines = picks.flatMap((pick) => {
    if (pick.entry === 'SetQuestionsStatus' && row.flags?.[row.name]) {
      return [`punchlist ${row.name} <questionId> <questionId>`];
    }
    const group = pick.entry ? entries.filter((entry) => entry.name === pick.entry) : entries;
    return usageGroups(group).map((choice) => entryUsage(row, choice, positionals, pick.when?.flag));
  });
  return [...new Set(lines)];
}

/** The flags the entries take, leaving out the properties the usage already shows as words. */
function flagsOf(entries: readonly EntryDescription[], words: readonly string[]): Map<string, Property> {
  const own = new Map<string, Property>();
  for (const { inputSchema } of entries) {
    const allowed = allowedFlagNames([inputSchema]);
    for (const [name, property] of Object.entries(propertiesOf(inputSchema))) {
      if (allowed.has(kebab(name)) && !words.includes(name)) own.set(name, property);
    }
  }
  return own;
}

/**
 * Flags that only choose an entry (such as `--checklist` or `--preview`) and are not an input property: usage shows
 * them, so the Flags table lists each with what its entry does.
 */
function choosingFlagRows(
  row: TypedRow, entries: readonly EntryDescription[], taken: ReadonlyMap<string, Property>,
): string[][] {
  const rows = new Map<string, string>();
  for (const pick of row.by ? uniquePicks(row.by) : []) {
    const flag = pick.when?.flag;
    if (!flag || taken.has(flag) || rows.has(flag)) continue;
    if (GLOBALS.some(([label]) => label.startsWith(`--${kebab(flag)} `))) continue;
    rows.set(flag, entries.find((entry) => entry.name === pick.entry)?.description ?? '');
  }
  return [...rows].map(([flag, text]) => [`--${kebab(flag)}`, text]);
}

function uniquePicks(picks: readonly TablePick[]): TablePick[] {
  const seen = new Set<string>();
  return picks.filter((pick) => {
    const key = `${pick.entry}:${pick.when?.flag ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Close and reopen take several question ids as words. Only mark takes --seen or a JSON --set (#2270).
function helpSpelling(row: TypedRow, spelling: string, descriptions: readonly EntryDescription[], slots: Positionals) {
  const preset = presetOf(row.flags?.[spelling]);
  const positionals = { ...slots };
  const byName = new Map(descriptions.map((entry) => [entry.name, entry]));
  const entries = row.entries.flatMap((name) => {
    const entry = byName.get(name);
    if (!entry) return [];
    const { inputSchema, words, supplied } = spellingInput(name, entry.inputSchema, preset);
    if (words.length) positionals[name] = words;
    if (!supplied.length) return [{ ...entry, inputSchema }];
    const properties = propertiesOf(inputSchema);
    for (const flag of supplied) delete properties[flag];
    if (name === 'SetQuestionsStatus') delete properties.set;
    return [{ ...entry, inputSchema: { ...inputSchema, properties } }];
  });
  const by = preset.status ? row.by?.filter((pick) => !pick.when?.flag) : row.by;
  const shown = entries.filter((entry) => !by || by.some((pick) => pick.entry === entry.name));
  const aliases = [row.name, ...row.aliases].filter((name) => name !== spelling);
  return { row: { ...row, name: spelling, aliases, by }, entries: shown, positionals };
}

/** The help for one typed name: usage, each flag as its schema describes it, and what each entry does. */
export function commandHelp(
  typed: TypedRow, descriptions: readonly EntryDescription[], slots: Positionals, pageSize: number,
  spelling = typed.name,
): string {
  const { row, entries, positionals } = helpSpelling(typed, spelling, descriptions, slots);
  const flags = flagsOf(entries, []);
  const local = LOCAL.find(([name]) => name === row.name);
  const usage = local ? [`punchlist ${local[1]}`] : usageLines(row, entries, positionals);
  const own = [...flags].map(([name, property]) => {
    const shape = takesJson(property) ? `JSON shape: ${jsonShape(property)}` : '';
    return [flagLabel(name, property), [property.description, shape].filter(Boolean).join(' ')];
  });
  const globals = GLOBALS.filter(([label]) => !(flags.has('base') && label.startsWith('--base ')));
  const pages = flags.has('page') ? [`Lists show ${pageSize} rows a page; --page <number> reads another page.`] : [];
  return [
    ...usage.map((line, at) => `${at === 0 ? 'Usage' : '      '}: ${line}`),
    row.aliases.length ? `Also typed as: ${row.aliases.join(', ')}` : '',
    '',
    ...(local ? [local[2]] : entries.map((entry) => entry.description)),
    ...pages,
    '',
    'Flags:',
    ...columns([...own, ...choosingFlagRows(row, entries, flags), ...globals]),
    '',
    EXIT_LINE,
  ].filter((line, at, all) => line !== '' || all[at - 1] !== '').join('\n');
}
