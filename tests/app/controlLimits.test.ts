import { describe, it, expect } from 'vitest';
import { control, checkControl, notes, type Control } from '../../src/control';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** a limit in the control file: its path, shipped value, and the range it may take */
type Limit = [path: string, shipped: number, min: number, max: number];

/** limits on how often and how long a failed step is tried again, and how long a conversion may take */
const RETRIES: Limit[] = [
  ['limits.describeTries', 3, 1, 5],
  ['timings.describeRest', MINUTE, 10 * SECOND, HOUR],
  ['limits.replyTries', 5, 1, 20],
  ['timings.replyRetryFirst', 5 * SECOND, SECOND, MINUTE],
  ['timings.replyRetryMax', MINUTE, MINUTE, HOUR],
  ['limits.logRetries', 40, 1, 1000],
  ['timings.logRetryEvery', 30 * SECOND, SECOND, HOUR],
  ['limits.stuckParts', 3, 1, 20],
  ['limits.recordTries', 3, 1, 20],
  ['limits.busyTries', 3, 1, 10],
  ['limits.dropTries', 2, 0, 10],
  ['timings.processWait', 5 * MINUTE, 10 * SECOND, HOUR],
  ['timings.recordWait', 2 * SECOND, SECOND, MINUTE],
  ['limits.replanNow', 10, 1, 100],
  ['limits.ssoTries', 3, 1, 20],
  ['timings.convertWait', 2 * MINUTE, 10 * SECOND, HOUR],
];

/** limits on how much goes into one model call, and how many calls or reads run at once */
const BATCHES: Limit[] = [
  ['limits.describeAtOnce', 4, 1, 20],
  ['limits.sameAtOnce', 4, 1, 20],
  ['limits.folderAtOnce', 3, 1, 20],
  ['limits.checklistBatch', 120, 10, 1000],
  ['limits.sameBatch', 3000, 100, 20_000],
  ['limits.issuesBatch', 400, 10, 5000],
  ['limits.memoRateBatch', 40, 5, 500],
  ['limits.heardBatch', 50, 5, 500],
  ['limits.arrivals', 100, 10, 1000],
  ['limits.sortPaths', 150, 10, 1000],
  ['limits.coreBest', 100, 10, 1000],
  ['limits.titleWords', 40, 5, 200],
  ['limits.keywordsKept', 30, 5, 200],
];

/** limits on how much the model or a person writes into a record, and how much the app keeps */
const WRITES_AND_KEEPS: Limit[] = [
  ['memo.riskWords', 200, 50, 1000],
  ['memo.summaryWords', 170, 50, 1000],
  ['memo.riskTitleWords', 12, 3, 50],
  ['limits.whyWords', 20, 5, 200],
  ['limits.titleMax', 300, 50, 1000],
  ['limits.dealNameMax', 120, 40, 255],
  ['limits.folderLabelMax', 60, 20, 255],
  ['limits.undoKept', 200, 50, 5000],
  ['limits.auditEntries', 200, 10, 100_000],
  ['limits.putAwayKept', 2000, 100, 100_000],
  ['limits.folderChatsKept', 30, 5, 1000],
  ['limits.openPdfsKept', 20, 1, 500],
  ['limits.historyTurns', 6, 1, 50],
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

const GROUPS = [['retries', RETRIES], ['batch', BATCHES], ['writing and keeping', WRITES_AND_KEEPS]] as const;
describe.each(GROUPS)('the %s limits in the control file', (_name, limits) => {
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

/** a limit with no upper bound: any whole number from 1 up (a bound needs a service refusal or a decision) */
describe('limits.pagesCounted', () => {
  it('ships as 2, with a note', () => {
    expect(control.limits.pagesCounted).toBe(2);
    expect(notes['limits.pagesCounted']).toMatch(/\S/);
  });
  it.each([1, 2, 50, 100_000])('accepts %i', (value) => {
    expect(checkControl(withValue('limits.pagesCounted', value))).toEqual([]);
  });
  it.each([0, -1, 1.5])('refuses %s', (value) => {
    const problems = checkControl(withValue('limits.pagesCounted', value));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^limits\.pagesCounted must be a whole number of 1 or more/);
  });
});
