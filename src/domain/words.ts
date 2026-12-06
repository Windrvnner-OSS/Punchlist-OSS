/**
 * The words the search index keeps, shared by the backend's index and by the app's keyword matches (#1218): a text is
 * split wherever a name is split, the control file's filler words are left out, and a plural and its singular are one
 * word. Nothing is left out for being short, a letter, or a number.
 */
import { control } from '../control';
import { comparisonKey } from './names';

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
export function distinctWordOverlap(query: ReadonlySet<string>, documentWords: ReadonlySet<string>): number {
  let count = 0;
  for (const word of query) {
    if (documentWords.has(word)) count++;
  }
  return count;
}

const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;
const INSIDE_WORD = /(?<=[\p{L}\p{N}\p{M}])/uy;

export type WordStartRank = 0 | 1 | 2;

/** Match one contiguous phrase from a word start, with written separators (#1889). */
export function wordStartSearch(typed: string) {
  const query = comparisonKey(typed.trim());
  const leadingSeparator = !LETTER_OR_NUMBER.test(String.fromCodePoint(query.codePointAt(0) ?? 0));
  const hasWord = LETTER_OR_NUMBER.test(query);
  const rankKey = (text: string): WordStartRank => {
    if (!query) return 0;
    if (!hasWord) return 2;
    for (let offset = text.indexOf(query); offset >= 0; offset = text.indexOf(query, offset + 1)) {
      // Use a Unicode lookbehind so a supplementary-plane letter still counts as one letter.
      INSIDE_WORD.lastIndex = offset;
      if (leadingSeparator || !INSIDE_WORD.test(text)) return offset === 0 ? 0 : 1;
    }
    return 2;
  };
  const rank = (input: string) => rankKey(comparisonKey(input));
  return { rank, rankKey, matches: (text: string) => rank(text) !== 2 };
}

export const wordStartMatcher = (typed: string): ((text: string) => boolean) => wordStartSearch(typed).matches;
