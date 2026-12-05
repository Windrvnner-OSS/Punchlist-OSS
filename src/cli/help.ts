import type { CatalogDescription } from '../app/catalog';

/** What the runner needs of a catalog description: the host's `mcp` mark is not its concern. */
export type EntryDescription = Pick<CatalogDescription, 'name' | 'description' | 'inputSchema'>;
import { EXIT } from './output';
import type { TypedRow } from './resolve';

interface Property { type?: string; description?: string }
type Positionals = Readonly<Record<string, readonly string[]>>;

const DEAL_SLOTS = ['deal', 'dealId'];
const kebab = (property: string) => property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

const GLOBALS = [
  ['--deal <number or exact name>', 'Use this deal for one command; `open` sets the deal for later commands'],
  ['--format <text|json>', 'Print readable text (default) or JSON as {ok, command, deal, data}'],
  ['--approve <receipt>', 'Approve a big action the last run described, using the receipt it printed'],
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
  const lines = rows.filter((row) => !row.planned).map((row) => {
    const label = row.aliases.length ? `${row.name} (${row.aliases.join(', ')})` : row.name;
    return [label, described.get(row.entries[0]) ?? ''];
  });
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
    for (const [name, property] of Object.entries(properties)) {
      if (!DEAL_SLOTS.includes(name) && !words.includes(name)) flags.set(name, property);
    }
  }
  const usage = ['punchlist', row.name, ...words.map((word) => `[${word}]`),
    ...[...flags].map(([name, property]) => `[${flagLabel(name, property)}]`)].join(' ');
  const own = [...flags].map(([name, property]) => [flagLabel(name, property), property.description ?? '']);
  const pages = flags.has('page') ? [`Lists show ${pageSize} rows a page; --page <number> reads another page.`] : [];
  return [
    `Usage: ${usage}`,
    row.aliases.length ? `Also typed as: ${row.aliases.join(', ')}` : '',
    '',
    ...entries.map((entry) => entry.description),
    ...pages,
    '',
    'Flags:',
    ...columns(own),
    ...columns(GLOBALS),
    '',
    EXIT_LINE,
  ].filter((line, at, all) => line !== '' || all[at - 1] !== '').join('\n');
}
