import { fail, invalid, ok, type Result } from '../domain/result';

export interface ArgvOptions {
  /** Long names of the flags that take no value. */
  booleans: ReadonlySet<string>;
  /** Short flag letters mapped to their long names. */
  short: Readonly<Record<string, string>>;
}

export interface Parsed {
  /** Command words and positional values, in the order typed. */
  words: string[];
  /** Each valued flag by long name, with every value in the order typed. */
  flags: Map<string, string[]>;
  /** The boolean flags that were present. */
  booleans: Set<string>;
}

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

/** Words before flags is the usual order, but a flag may appear anywhere; `--` ends flags (#1739). */
export function parseArgv(argv: string[], options: ArgvOptions): Result<Parsed> {
  const parsed: Parsed = { words: [], flags: new Map(), booleans: new Set() };
  for (let at = 0; at < argv.length; at += 1) {
    const token = argv[at];
    if (token === '--') {
      parsed.words.push(...argv.slice(at + 1));
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      parsed.words.push(token);
      continue;
    }
    const [flag, assigned] = splitAssigned(token);
    const name = longName(flag, options);
    if (options.booleans.has(name)) {
      parsed.booleans.add(name);
      continue;
    }
    const value = assigned ?? argv[at + 1];
    if (value === undefined) return fail(invalid(`--${name} needs a value`));
    if (assigned === undefined) at += 1;
    parsed.flags.set(name, [...(parsed.flags.get(name) ?? []), value]);
  }
  return ok(parsed);
}
