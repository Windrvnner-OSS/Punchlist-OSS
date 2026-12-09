/** BMP characters XML 1.0 cannot carry, as the inside of a character class. */
export const XML_FORBIDDEN_BMP = '\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\ufffe\\uffff';

// Unicode mode matches a surrogate pair as one valid character, leaving only lone surrogates to report.
const UNWRITABLE = new RegExp(`[${XML_FORBIDDEN_BMP}\\uD800-\\uDFFF]`, 'gu');
const HIDDEN_IN_LABEL = new RegExp(`[${XML_FORBIDDEN_BMP}\\uD800-\\uDFFF\\r]`, 'gu');

export const unwritableXmlCharacters = (text: string): string[] => text.match(UNWRITABLE) ?? [];

export const codePointLabel = (character: string): string =>
  'U+' + character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');

export const visibleControls = (text: string): string => text.replace(HIDDEN_IN_LABEL, codePointLabel);
