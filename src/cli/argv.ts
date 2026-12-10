import { fail, invalid, ok, type Result } from '../domain/result';

/** Empty text and revision zero are supplied values. Validation belongs to the command. */
const isSupplied = <T>(value: T | undefined): value is T => value !== undefined;

type Scope = { deal?: string; base?: number | string; file?: string };

const scopeFlag = (scope: Scope): keyof Scope | undefined =>
  (['deal', 'base', 'file'] as const).find((name) => isSupplied(scope[name]));

export const hasScope = (scope: Scope): boolean => scopeFlag(scope) !== undefined;

interface ArgvOptions {
  /** Long names of the flags that take no value. */
  booleans: ReadonlySet<string>;
  /** Short flag letters mapped to their long names. */
  short: Readonly<Record<string, string>>;
  /** A boolean flag given `=text` is read as a valued flag, to find the command before its flags are typed. */
  lenient?: boolean;
  /** Every flag name some command takes: a valueless flag not in it is unknown, not "needs a value". */
  known?: (name: string) => boolean;
}

export interface Parsed {
  /** Command words and positional values, in the order typed. */
  words: string[];
  /** Each valued flag by long name, with every value in the order typed. */
  flags: Map<string, string[]>;
  /** The boolean flags that were present. */
  booleans: Set<string>;
  /** Each flag's long name with the first spelling the person typed (`-V`, `--V`), for messages. */
  typed?: Map<string, string>;
}

/** `--version` anywhere before `--` asks for the version. */
export function asksVersion(argv: string[]): boolean {
  const stop = argv.indexOf('--');
  return (stop < 0 ? argv : argv.slice(0, stop)).includes('--version');
}

/** A single dash before several letters (`-format`, `-hx`, `-f=x`): POSIX short flags are one letter. */
function singleDashWord(token: string, options: ArgvOptions): string | undefined {
  if (token.startsWith('--') || token.length <= 2) return undefined;
  const name = token.slice(1).split('=')[0];
  if (name.length > 1) {
    return `${token} is not a flag. Long flags start with two dashes (--${name}); short flags are one letter.`;
  }
  const takesNoValue = options.booleans.has(options.short[name] ?? name);
  const advice = takesNoValue ? `type -${name} alone` : `give the value as the next word: -${name} <value>`;
  return `${token} is not a flag. A short flag never takes "=": ${advice}.`;
}

/** A flag as the person typed it (`-f`, `--file`), for messages. */
export const flagWord = (spelled: { typed?: Map<string, string> }, name: string) =>
  spelled.typed?.get(name) ?? `--${name}`;

function longName(token: string, options: ArgvOptions): string {
  if (token.startsWith('--')) return token.slice(2);
  return options.short[token.slice(1)] ?? token.slice(1);
}

/** Split `--name=value` into its name and value; a token with no `=` has no value. */
function splitAssigned(token: string): [string, string | undefined] {
  const at = token.indexOf('=');
  if (!token.startsWith('--') || at < 0) return [token, undefined];
  return [token.slice(0, at), token.slice(at + 1)];
}

/** A boolean flag's value: `=true`/`=false`, or a following `true`/`false` word (`--ask-same false`, #1739). */
function booleanValue(argv: string[], at: number, name: string, assigned: string | undefined) {
  const spoken = assigned === undefined && ['true', 'false'].includes(argv[at + 1]);
  if (spoken) return { name, value: argv[at + 1], next: at + 2 };
  return { name, value: assigned ?? 'true', next: at + 1 };
}

type Flag = { name: string; value?: string };

/** Why a flag has no value: a flag no command takes is unknown, any other needs its value. */
function missingValue(typed: string, name: string, options: ArgvOptions): string {
  if (options.known && !options.known(name)) return `Unknown flag ${typed}. Run \`punchlist --help\`.`;
  return `${typed} needs a value`;
}

/** Read the flag at `argv[at]`: its long name and value (from `=` or the next word), and where reading goes on. */
function readFlag(argv: string[], at: number, options: ArgvOptions): Result<Flag & { next: number }> {
  const refused = singleDashWord(argv[at], options);
  if (refused) return fail(invalid(refused));
  const [typed, assigned] = splitAssigned(argv[at]);
  const name = longName(typed, options);
  const readable = assigned === undefined || ['true', 'false'].includes(assigned);
  const isFlagOnly = options.booleans.has(name) && (readable || !options.lenient);
  if (isFlagOnly) {
    if (assigned !== undefined && !['true', 'false'].includes(assigned)) {
      return fail(invalid(`--${name} is on or off: use --${name}, --${name}=true or --${name}=false`));
    }
    return ok(booleanValue(argv, at, name, assigned));
  }
  const value = assigned ?? argv[at + 1];
  // a value that starts like a flag is the next flag: type --name=value to give such text as the value
  if (value === undefined || (assigned === undefined && value.startsWith('-') && value !== '-')) {
    // finding the command only needs the words, so a flag with no value is skipped there
    if (options.lenient) return ok({ name, value: '', next: at + 1 });
    return fail(invalid(missingValue(typed, name, options), { flag: name, typed }));
  }
  return ok({ name, value, next: assigned === undefined ? at + 2 : at + 1 });
}

/** Keep a flag: a boolean is present, or explicitly false; any other flag collects its values in order. */
function record(parsed: Parsed, name: string, value: string, isBoolean: boolean): void {
  if (!isBoolean) {
    parsed.flags.set(name, [...(parsed.flags.get(name) ?? []), value]);
  } else if (value === 'false') {
    parsed.booleans.delete(name);
    parsed.flags.set(name, ['false']);
  } else {
    parsed.flags.delete(name);
    parsed.booleans.add(name);
  }
}

/** Words before flags is the usual order, but a flag may appear anywhere; `--` ends flags (#1739). */
export function parseArgv(argv: string[], options: ArgvOptions): Result<Parsed> {
  const parsed: Parsed = { words: [], flags: new Map(), booleans: new Set(), typed: new Map() };
  let at = 0;
  while (at < argv.length) {
    const token = argv[at];
    if (token === '--') {
      for (let index = at + 1; index < argv.length; index++) parsed.words.push(argv[index]);
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      parsed.words.push(token);
      at += 1;
      continue;
    }
    const read = readFlag(argv, at, options);
    if (!read.ok) return read;
    const { name, value, next } = read.value;
    parsed.typed?.set(name, parsed.typed.get(name) ?? splitAssigned(argv[at])[0]);
    record(parsed, name, value as string, options.booleans.has(name));
    at = next;
  }
  return ok(parsed);
}
