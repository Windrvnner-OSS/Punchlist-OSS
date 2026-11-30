/** Patterns shared by the document-family readers for a part that names its instrument. */
export const RELATION_ORDINAL = '(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth'
  + '|eleventh|twelfth|thirteenth|fourteenth|fifteenth|\\d+(?:st|nd|rd|th))';
export const RELATION_ID = '(?:(?:no\\.?|number|#)\\s*)?'
  + '(?:\\d+(?:\\.\\d+)*[a-z]?(?:\\([a-z0-9]+\\))*|part\\s+[a-z0-9]+|[a-z](?:-\\d+)?'
  + '|[ivxlc]+|one|two|three|four|five|six|seven|eight|nine|ten)(?![a-z0-9])';
export const RELATION_CONNECTOR = '(?:to|of|re|under|for)';
export const RELATION_TARGET = RELATION_CONNECTOR + '\\s+(?:the\\s+)?';

const escapePattern = (text: string) => text.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
/** These change-order abbreviations need a separator before the number. */
const TIGHT = new Set(['co', 'pco', 'vo']);

/** Alternatives with the optional plurals, periods, and number boundaries used in document names. */
export function nameAlternatives(words: string[]): string {
  return [...words].sort((a, b) => b.length - a.length || (a < b ? -1 : 1)).map((word) => {
    const name = escapePattern(word).replace(/\s+/g, '\\s+');
    return name + '(?:e?s)?\\.?' + (TIGHT.has(word) ? '(?![0-9])' : '');
  }).join('|');
}

/** The name of an agreement part, followed by the agreement it names. */
export const namedRelation = (words: string) =>
  '(?:' + RELATION_ORDINAL + '\\s+)?(?:' + words + ')(?:\\s*-?\\s*' + RELATION_ID + ')?\\s+'
    + RELATION_TARGET + '(.+)';
