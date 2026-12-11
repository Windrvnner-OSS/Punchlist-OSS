// A model's text goes into one Excel cell. A reply with text over the target (`limits.textShare` of a cell) cannot
// be used: it is asked again like any reply its caller cannot use, and is never cut (docs/decisions.md, cell limit).
import { MODEL_TEXT_MAX, overTarget } from '../domain/importExport';
import { replyUnits } from './citationUnits';
import { isObject, objectsIn, readJson } from './lenient';

/** Structured bodies still occupy one cell, independent of their number of units. */
function overlongUnits(value: Record<string, unknown>): boolean {
  if (!Array.isArray(value.body) || !value.body.some(Array.isArray)) return false;
  const parsed = replyUnits(value, 'body');
  return parsed.ok && overTarget(parsed.value.map((paragraph) => paragraph.map((unit) => unit.sentence).join(' ')));
}

/** Whether a string anywhere in a parsed reply, or the strings of a list together, are over the target. */
function anyOver(value: unknown): boolean {
  if (typeof value === 'string') return overTarget(value);
  if (!value || typeof value !== 'object') return false;
  if (isObject(value)) return overlongUnits(value) || Object.values(value).some(anyOver);
  if (!Array.isArray(value)) return false;
  // the strings of a list (a detail's paragraphs, a gap's needs) are saved into one cell, as `prose` reads them
  const text = value.filter((member): member is string => typeof member === 'string' && !!member.trim());
  if (overTarget(text)) return true;
  return value.some((x) => anyOver(x));
}

/** `Unusable` for a call whose reply text can reach a cell: true when any text in the reply is over the target. */
export const overlongText = (text: string): boolean => {
  // every object the reply holds, not only the first: the caller may read another one, and so may a later reader
  const found = [...objectsIn(text), readJson(text, [])];
  return found.some((reply) => !!reply && anyOver(reply));
};

/** what a call that is asked again after a reply with text over the target is told, in its prompt */
export const OVER_TARGET_REASON = (() => {
  const target = MODEL_TEXT_MAX.toLocaleString('en-US');
  return `\n\nYour last reply had a text over ${target} characters. `
    + `Keep every text you write under ${target} characters: each goes into one spreadsheet cell.`;
})();
