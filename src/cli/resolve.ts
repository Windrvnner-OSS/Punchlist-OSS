import { fail, ok, type Result } from '../domain/result';

/** One typed command: the shape of a row in the typed-name table (`src/app/typedNames.ts`). */
export interface TypedRow {
  name: string;
  aliases: readonly string[];
  /** The catalog names this typed name stands for. */
  entries: readonly string[];
  /** Flag values this name presets, such as `enable items` presetting `off`. */
  flags?: Readonly<Record<string, string>>;
  /** Some of its entries are not public yet: the help leaves the name out until they are. */
  planned?: true;
}

export type RowIndex = ReadonlyMap<string, TypedRow>;

const MAX_WORDS = 2;

/** Map every typed name and alias to its row, refusing a clash or a name over two words (#1739). */
export function indexRows(rows: readonly TypedRow[]): RowIndex {
  const index = new Map<string, TypedRow>();
  for (const row of rows) {
    for (const typed of [row.name, ...row.aliases]) {
      if (typed.split(' ').length > MAX_WORDS) throw new Error(`"${typed}" is over two words`);
      if (index.has(typed)) throw new Error(`"${typed}" names two commands`);
      index.set(typed, row);
    }
  }
  return index;
}

/** The longest leading words that name a row; what follows is the command's own arguments. */
export function resolveWords(index: RowIndex, words: string[]): Result<{ row: TypedRow; rest: string[] }> {
  for (let count = Math.min(MAX_WORDS, words.length); count > 0; count -= 1) {
    const row = index.get(words.slice(0, count).join(' '));
    if (row) return ok({ row, rest: words.slice(count) });
  }
  return fail({
    kind: 'notFound',
    message: `"${words.slice(0, MAX_WORDS).join(' ')}" is not a command. Run \`punchlist --help\` for the list.`,
  });
}
