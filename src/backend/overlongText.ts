// A model's text goes into one Excel cell. A reply with text over the target (`limits.textShare` of a cell) cannot
// be used: it is asked again like any reply its caller cannot use, and is never cut (docs/decisions.md, Excel's cell limit).
import { overTarget } from '../domain/importExport';
import { readJson } from './lenient';

/** the field whose paragraphs are saved together in one cell: a finding's detail */
const DETAIL = 'body';

/** Whether a string anywhere in a parsed reply, or a detail's paragraphs together, are over the target. */
function anyOver(value: unknown, key = ''): boolean {
  if (typeof value === 'string') return overTarget(value);
  if (!value || typeof value !== 'object') return false;
  if (!Array.isArray(value)) return Object.entries(value).some(([k, v]) => anyOver(v, k));
  if (key === DETAIL && value.every((x) => typeof x === 'string') && overTarget(value)) return true;
  return value.some((x) => anyOver(x));
}

/** `Unusable` for a call whose reply text can reach a cell: true when any text in the reply is over the target. */
export const overlongText = (text: string): boolean => {
  const reply = readJson(text, []);
  return !!reply && anyOver(reply);
};
