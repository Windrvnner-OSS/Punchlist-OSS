/**
 * The words the search index keeps, shared by the backend's index and by the app's keyword matches (#1218): a text is
 * split wherever a name is split, the control file's filler words are left out, and a plural and its singular are one
 * word. Nothing is left out for being short, a letter, or a number.
 */
import { control } from '../control';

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

let lastTyped: { text: string; matcher: (text: string) => boolean } | undefined;

/** A text's words as a person types them, in lower case: split at anything that is not a letter or a digit. */
const typedWordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Whether a text matches what is typed in a search box: every typed word starts a word of the text, in any order, so
 * "contrac" finds "contract" and "cat" does not find "location". Words are split where a person types a break, so
 * "nextera" finds "NextEra", with no plural folding. A blank box keeps every text; typed characters with no letter
 * or digit match none. The last typed text is kept, so one search over thousands of rows splits it once.
 */
export function wordStartMatcher(typed: string): (text: string) => boolean {
  if (lastTyped?.text === typed) return lastTyped.matcher;
  const typedWords = typedWordsOf(typed);
  const blank = !typed.trim();
  const matcher = (text: string) => {
    if (blank) return true;
    if (!typedWords.length) return false;
    const words = typedWordsOf(text);
    return typedWords.every((typedWord) => words.some((word) => word.startsWith(typedWord)));
  };
  lastTyped = { text: typed, matcher };
  return matcher;
}
