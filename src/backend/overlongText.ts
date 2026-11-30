// A model's text goes into one Excel cell. A reply with text over the target (`limits.textShare` of a cell) cannot
// be used: it is asked again like any reply its caller cannot use, and is never cut (docs/decisions.md, cell limit).
import { overTarget } from '../domain/importExport';
import { readJson } from './lenient';

/** Whether a string anywhere in a parsed reply, or the paragraphs of a list of strings together, are over the target. */
function anyOver(value: unknown): boolean {
  if (typeof value === 'string') return overTarget(value);
  if (!value || typeof value !== 'object') return false;
  if (!Array.isArray(value)) return Object.values(value).some((v) => anyOver(v));
  // a list of strings (a detail's paragraphs, a gap's needs) is saved into one cell
  if (value.every((x) => typeof x === 'string') && overTarget(value)) return true;
  return value.some((x) => anyOver(x));
}

/** `Unusable` for a call whose reply text can reach a cell: true when any text in the reply is over the target. */
export const overlongText = (text: string): boolean => {
  const reply = readJson(text, []);
  return !!reply && anyOver(reply);
};
