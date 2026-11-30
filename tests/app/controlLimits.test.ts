import { describe, it, expect } from 'vitest';
import { control, checkControl, notes, type Control } from '../../src/control';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** a limit in the control file: its path, shipped value, and the range it may take */
type Limit = [path: string, shipped: number, min: number, max: number];

/** limits on how often and how long a failed step is tried again */
const RETRIES: Limit[] = [
  ['limits.describeTries', 3, 1, 5],
  ['timings.describeRest', MINUTE, 10 * SECOND, HOUR],
  ['limits.replyTries', 5, 1, 20],
  ['timings.replyRetryFirst', 5 * SECOND, SECOND, MINUTE],
  ['timings.replyRetryMax', MINUTE, MINUTE, HOUR],
  ['limits.logRetries', 40, 1, 1000],
  ['timings.logRetryEvery', 30 * SECOND, SECOND, HOUR],
  ['limits.stuckParts', 3, 1, 20],
  ['limits.replanNow', 10, 1, 100],
  ['limits.ssoTries', 3, 1, 20],
];

const at = (c: Control, path: string): number => {
  const [group, key] = path.split('.');
  return (c as unknown as Record<string, Record<string, number>>)[group][key];
};
const withValue = (path: string, value: number): Control => {
  const [group, key] = path.split('.');
  const copy = structuredClone(control) as unknown as Record<string, Record<string, number>>;
  copy[group][key] = value;
  return copy as unknown as Control;
};

describe.each([['retries', RETRIES]])('the %s limits in the control file', (_name, limits) => {
  it.each(limits)('%s ships as %i, with a note', (path, shipped) => {
    expect(at(control, path)).toBe(shipped);
    expect(notes[path]).toMatch(/\S/);
  });
  it.each(limits)('%s takes its smallest and largest value', (path, _shipped, min, max) => {
    expect(checkControl(withValue(path, min))).toEqual([]);
    expect(checkControl(withValue(path, max))).toEqual([]);
  });
  it.each(limits)('%s refuses a value outside %i to %i', (path, _shipped, min, max) => {
    for (const value of [min - 1, max + 1]) {
      const problems = checkControl(withValue(path, value));
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(new RegExp(`^${path.replace('.', '\\.')} must be`));
    }
  });
});
