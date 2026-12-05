import type { CatalogDescription } from '../app/catalog';

/** What the runner needs of a catalog description: the host's `mcp` mark is not its concern. */
export type EntryDescription = Pick<CatalogDescription, 'name' | 'description' | 'inputSchema'>;
import { allowedFlagNames } from './input';
import { EXIT } from './output';
import type { TypedRow } from './resolve';

interface Property { type?: string; description?: string }
type Positionals = Readonly<Record<string, readonly string[]>>;

const kebab = (property: string) => property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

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

function flagLabel(property: string, { type }: Property): string {
  const name = `--${kebab(property)}`;
  if (type === 'boolean') return name;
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
  const shown = rows.filter((row) => !row.planned).map((row) => {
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
    EXIT_LINE,
    'Run `punchlist <command> --help` for one command.',
  ].join('\n');
}

/** The help for one typed name: usage, each flag as its schema describes it, and what each entry does. */
export function commandHelp(
  row: TypedRow, descriptions: readonly EntryDescription[], positionals: Positionals, pageSize: number,
): string {
  const entries = row.entries.flatMap((name) => descriptions.filter((entry) => entry.name === name));
  const words = [...new Set(row.entries.flatMap((name) => positionals[name] ?? []))];
  const flags = new Map<string, Property>();
  for (const entry of entries) {
    const properties = (entry.inputSchema as { properties?: Record<string, Property> }).properties ?? {};
    const allowed = allowedFlagNames([entry.inputSchema]);
    for (const [name, property] of Object.entries(properties)) {
      if (allowed.has(kebab(name)) && !words.includes(name)) flags.set(name, property);
    }
  }
  const local = LOCAL.find(([name]) => name === row.name);
  const usage = local ? `punchlist ${local[1]}` : ['punchlist', row.name, ...words.map((word) => `[${word}]`),
    ...[...flags].map(([name, property]) => `[${flagLabel(name, property)}]`)].join(' ');
  const own = [...flags].map(([name, property]) => [flagLabel(name, property), property.description ?? '']);
  const pages = flags.has('page') ? [`Lists show ${pageSize} rows a page; --page <number> reads another page.`] : [];
  return [
    `Usage: ${usage}`,
    row.aliases.length ? `Also typed as: ${row.aliases.join(', ')}` : '',
    '',
    ...(local ? [local[2]] : entries.map((entry) => entry.description)),
    ...pages,
    '',
    'Flags:',
    ...columns([...own, ...GLOBALS]),
    '',
    EXIT_LINE,
  ].filter((line, at, all) => line !== '' || all[at - 1] !== '').join('\n');
}
