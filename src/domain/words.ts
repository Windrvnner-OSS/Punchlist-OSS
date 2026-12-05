/**
 * The words the search index keeps, shared by the backend's index and by the app's keyword matches (#1218): a text is
 * split wherever a name is split, the control file's filler words are left out, and a plural and its singular are one
 * word. Nothing is left out for being short, a letter, or a number.
 */
import { control } from '../control';
import { compareNameWords, nameWords, prepareNameWord } from './names';

/** the control file's filler words, in lower case: the words every sentence has */
const INDEX_FILLER = new Set(control.lists.indexFiller.map((w) => w.toLowerCase()));

/**
 * A text as the words a search compares: split wherever a name is split, so that a file is found however it was
 * named. "Power-Purchase-Agreement_executed", "PowerPurchaseAgreement" and "power purchase agreement" give the same
 * words; "O&M" is one word, "om"; letters of any alphabet and digits are kept. Nothing is left out here for being
 * short or common: that is for whoever compares.
 */
export function tokens(text: string): string[] {
  return text.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2').toLowerCase()
    .replace(/(^|[^\p{L}\p{N}])(\p{L})\s*&\s*(\p{L})(?![\p{L}\p{N}])/gu, '$1$2$3').match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** a word as a search compares it: a plural and its singular are one word */
export function fold(w: string): string {
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

/** A text's words as the word index keeps them, in order: split by `tokens`, filler left out, plurals folded. */
export function indexWords(text: string, filler = INDEX_FILLER): string[] {
  return tokens(text).filter((w) => !filler.has(w)).map(fold);
}

/** The index's words with document search filler removed (#1218, #1889). */
const SEARCH_FILLER = new Set(control.lists.searchFiller.map((word) => word.toLowerCase()));
export const searchTerms = (text: string): string[] => indexWords(text, SEARCH_FILLER);

/** The no-index document score counts each matching query word once (#1889). */
export function distinctWordOverlap(query: ReadonlySet<string>, document: ReadonlySet<string>): number {
  let count = 0;
  for (const word of query) if (document.has(word)) count++;
  return count;
}

const LETTER_WITH_MARKS = /[\p{L}\p{N}]\p{M}*/gu;
const ASCII = /^[\x00-\x7F]*$/;
const ASCII_WORD = /[a-z0-9]/;
const ORDERED_PREFIX_WORD = /^[\p{Script=Latin}\p{Unified_Ideograph}\p{M}0-9]+$/u;

export interface WordText { text: string; ascii?: string }

export function prepareWordText(text: string): WordText {
  return { text, ...(ASCII.test(text) && { ascii: text.toLowerCase() }) };
}

function asciiStart(typed: string, text: string, leading: string): number {
  let offset = text.indexOf(typed);
  while (offset > 0 && !leading && ASCII_WORD.test(text[offset - 1])) offset = text.indexOf(typed, offset + 1);
  return offset;
}

/** Search from actual letter boundaries, not inside the weights of a letter such as ß (#1889). */
function collatedPrefix(text: string, typed: string): boolean {
  if (ASCII.test(text) && ASCII.test(typed)) return text.toLowerCase().startsWith(typed.toLowerCase());
  const ends = Array.from(text.matchAll(LETTER_WITH_MARKS), ({ 0: letters, index }) => index + letters.length);
  const compareAt = (end: number) => compareNameWords(prepareNameWord(text.slice(0, end)), typed);
  // The en-US collator orders Latin and unified Han prefixes. Other scripts can reorder earlier letters as a
  // prefix grows (Thai and Lao visual-order vowels), so check their real boundaries with the same collator.
  if (!ORDERED_PREFIX_WORD.test(prepareNameWord(text))) return ends.some((end) => compareAt(end) === 0);
  let left = 0;
  let right = ends.length - 1;
  while (left <= right) {
    const middle = Math.floor((left + right) / 2);
    const order = compareAt(ends[middle]);
    if (order === 0) return true;
    if (order < 0) left = middle + 1;
    else right = middle - 1;
  }
  return false;
}

type TypedWord = { word: string; after: string };

function matchesSpan(text: string, words: RegExpExecArray[], first: number, typed: TypedWord[]): boolean {
  for (const [index, { word, after }] of typed.entries()) {
    const run = words[first + index];
    if (!run) return false;
    const last = index === typed.length - 1;
    if (last && !after) return collatedPrefix(run[0], word);
    if (compareNameWords(prepareNameWord(run[0]), word) !== 0) return false;
    const end = run.index + run[0].length;
    if (last) return text.startsWith(after, end);
    const next = words[first + index + 1];
    if (!next || text.slice(end, next.index) !== after) return false;
  }
  return false;
}

/** Separators are compared as written, outside the name collator (#1889). */
function collatedStart(text: string, leading: string, typed: TypedWord[]): number {
  const words = [...nameWords(text)];
  for (const [index, run] of words.entries()) {
    const start = run.index - leading.length;
    if (start >= 0 && text.startsWith(leading, start) && matchesSpan(text, words, index, typed)) return start;
  }
  return -1;
}

export type WordStartRank = 0 | 1 | 2;

interface WordStartSearch {
  matches(text: string): boolean;
  /** The exact start (0), a later word start (1), or no match here (2). */
  rank(text: string | WordText): WordStartRank;
}

let lastTyped: { text: string; search: WordStartSearch } | undefined;

/** One contiguous phrase beginning at a word start. Blank keeps all, and punctuation alone matches nothing. */
export function wordStartSearch(typed: string): WordStartSearch {
  if (lastTyped?.text === typed) return lastTyped.search;
  const query = prepareWordText(typed.trim());
  const words = [...nameWords(query.text)];
  const leading = words.length ? query.text.slice(0, words[0].index) : '';
  const parts = words.map(({ 0: word, index }, at) => ({
    word: prepareNameWord(word), after: query.text.slice(index + word.length, words[at + 1]?.index),
  }));
  const rank = (input: string | WordText): WordStartRank => {
    if (!query.text) return 0;
    if (!parts.length) return 2;
    const text = typeof input === 'string' ? prepareWordText(input) : input;
    const offset = query.ascii !== undefined && text.ascii !== undefined
      ? asciiStart(query.ascii, text.ascii, leading) : collatedStart(text.text, leading, parts);
    return offset < 0 ? 2 : offset === 0 ? 0 : 1;
  };
  const search = { rank, matches: (text: string) => rank(text) !== 2 };
  lastTyped = { text: typed, search };
  return search;
}

export const wordStartMatcher = (typed: string): ((text: string) => boolean) => wordStartSearch(typed).matches;
