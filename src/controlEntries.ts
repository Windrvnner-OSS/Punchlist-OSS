/** One value: what it is now, a one-line note for whoever edits it, and what is wrong with a value outside its range
 * (null when fine). */
export interface Entry<T> {
  value: T;
  note: string;
  // A method lets any Entry<T> count as an Entry<unknown>.
  problem(v: T): string | null;
}

/** a whole number from `min` up; `max` only where the thing measured has a real top (a percentage, a file name) */
export const count = (value: number, note: string, min: number, max?: number): Entry<number> => ({
  value,
  note,
  problem: (v) => Number.isInteger(v) && v >= min && (max === undefined || v <= max) ? null : countProblem(min, max),
});
/** what is wrong with a whole number outside its range, naming the range */
const countProblem = (min: number, max?: number) => {
  const least = min.toLocaleString('en-US');
  const most = max === undefined ? '' : ` to ${max.toLocaleString('en-US')}`;
  return `must be a whole number from ${least}${most}`;
};
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** how a span of time is said in a message: "15 minutes", "5 seconds" */
function span(ms: number): string {
  if (ms % DAY === 0) return `${ms / DAY} days`;
  if (ms % HOUR === 0) return `${ms / HOUR} h`;
  if (ms % MINUTE === 0) return `${ms / MINUTE} min`;
  return `${ms / SECOND} s`;
}
/** the longest delay a Node timer holds, in milliseconds (about 24.8 days); a longer one fires at once */
export const TIMER_MAX = 2 ** 31 - 1;
/** the latest date a JavaScript Date holds, as a span in milliseconds; a longer one cannot be turned into a date */
export const DATE_MAX = 8.64e15;
/** a span of time in milliseconds, from `min` up to what a timer holds, or to `max` where no timer is involved */
export const time = (value: number, note: string, min: number, max = TIMER_MAX): Entry<number> => ({
  value,
  note,
  problem: (v) => Number.isInteger(v) && v >= min && v <= max ? null : timeProblem(min, max),
});
/** what is wrong with a span of time outside its range, naming the range */
const timeProblem = (min: number, max: number) =>
  `must be a time in milliseconds from ${span(min)} to ${max.toLocaleString('en-US')} ms`;
/** One timer delay for each retry, in milliseconds. An empty schedule makes no retries. */
export function retryWaits(value: readonly number[], note: string): Entry<readonly number[]> {
  const delay = time(1, '', 1);
  return {
    value,
    note,
    problem: (waits) => Array.isArray(waits) && [...waits].every((wait) => delay.problem(wait) === null)
      ? null : `must list whole millisecond delays from 1 to ${TIMER_MAX.toLocaleString('en-US')}`,
  };
}

/** on or off */
export const flag = (value: boolean, note: string): Entry<boolean> => ({
  value,
  note,
  problem: (v) => typeof v === 'boolean' ? null : 'must be true or false',
});
