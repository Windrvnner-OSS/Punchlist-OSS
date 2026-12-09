import { codePointLabel, XML_FORBIDDEN_BMP } from './xmlCharacters';

const ESCAPED = XML_FORBIDDEN_BMP + '\\r';
const CODE_LOOKING = new RegExp(`_(?=[xX][0-9a-fA-F]{4}(?:_|[${ESCAPED}]))|[${ESCAPED}]`, 'g');

export const excelEscapedCharacters = (text: string): string[] => text.match(new RegExp(`[${ESCAPED}]`, 'g')) ?? [];

export const firstExcelEscapedCharacter = (text: string): string | undefined =>
  new RegExp(`[${ESCAPED}]`).exec(text)?.[0];

/** Excel also needs CR escaped because XML folds raw CR to LF (#1152). */
export function encodeCellText(text: string): string {
  return text.replace(CODE_LOOKING, (character) =>
    character === '_' ? '_x005F_' : `_x${codePointLabel(character).slice(2)}_`);
}

/** Decode exactly once: a decoded underscore cannot start a second escape (#1149). */
export function decodeCellText(text: string): string {
  return text.replace(/_x([0-9a-f]{4})_/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}
