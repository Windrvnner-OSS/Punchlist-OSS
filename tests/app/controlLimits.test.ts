import { describe, it, expect } from 'vitest';
import { control, checkControl, notes, type Control } from '../../src/control';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const TIMER_MAX = 2 ** 31 - 1;
const DATE_MAX = 8.64e15;

/** a limit in the control file: its path, shipped value, its least, and its most (null: any larger value is fine) */
type Limit = [path: string, shipped: number, min: number, max: number | null];

/** limits on how often and how long a failed step is tried again, and how long a conversion may take */
const RETRIES: Limit[] = [
  ['limits.describeTries', 3, 1, null],
  ['timings.describeRest', MINUTE, 10 * SECOND, null],
  ['limits.replyTries', 5, 1, null],
  ['timings.replyRetryFirst', 5 * SECOND, SECOND, null],
  ['timings.replyRetryMax', MINUTE, MINUTE, null],
  ['limits.logRetries', 40, 1, null],
  ['timings.logRetryEvery', 30 * SECOND, SECOND, null],
  ['limits.stuckParts', 3, 1, null],
  ['limits.recordTries', 3, 1, null],
  ['limits.busyTries', 3, 1, null],
  ['limits.dropTries', 2, 0, null],
  ['timings.processWait', 5 * MINUTE, 10 * SECOND, null],
  ['timings.recordWait', 2 * SECOND, SECOND, null],
  ['limits.replanNow', 10, 1, null],
  ['timings.convertWait', 2 * MINUTE, 10 * SECOND, null],
  ['timings.busyFileRest', 10 * SECOND, 0, DATE_MAX],
  ['timings.heldSaveSettle', 15 * MINUTE, 0, DATE_MAX],
  ['timings.draftGiveUp', 15 * MINUTE, 1, TIMER_MAX],
  ['timings.folderWatchStuck', 10 * MINUTE, 1, DATE_MAX],
  ['timings.attachmentGrace', 10 * MINUTE, 0, DATE_MAX],
  ['timings.attachmentRetry', 30 * SECOND, 1, TIMER_MAX],
  ['timings.bootRetry', 10 * SECOND, 1, TIMER_MAX],
  ['timings.recoveredDealRetry', 30 * SECOND, 1, TIMER_MAX],
  ['limits.folderWatchFailedPolls', 30, 1, null],
  ['timings.hostStopGrace', 30 * SECOND, SECOND, null],
];

/** limits on how much goes into one model call, and how many calls or reads run at once */
const BATCHES: Limit[] = [
  ['limits.workbookCells', 2000, 1, null],
  ['limits.meaningIngestBatch', 256, 1, null],
  ['limits.workstreamReplyTokens', 16, 1, null],
  ['limits.describeAtOnce', 4, 1, null],
  ['limits.sameAtOnce', 4, 1, null],
  ['limits.folderAtOnce', 3, 1, null],
  ['limits.modelAtOnce', 4, 1, null],
  ['limits.checklistBatch', 120, 10, null],
  ['limits.sameBatch', 3000, 100, null],
  ['limits.issuesBatch', 400, 10, null],
  ['limits.memoRateBatch', 40, 5, null],
  ['limits.heardBatch', 50, 5, null],
  ['limits.arrivals', 100, 10, null],
  ['limits.sortPaths', 150, 10, null],
  ['limits.titleWords', 40, 5, null],
];

/** limits on how much the model or a person writes into a record, and how much the app keeps */
const WRITES_AND_KEEPS: Limit[] = [
  ['limits.meaningCacheBytes', 384 * 1024 * 1024, 0, null],
  ['limits.meaningCacheDocumentBytes', 8 * 1024 * 1024, 0, null],
  ['limits.convertedWorkbooksKept', 2, 1, null],
  ['limits.searchMemoMax', 50, 1, null],
  ['limits.searchMemoKept', 25, 1, null],
  ['limits.briefCacheMax', 100, 1, null],
  ['limits.briefCacheKept', 50, 1, null],
  ['limits.trackedChangesKept', 50, 0, null],
  ['limits.journalSlack', 50, 0, null],
  ['memo.riskWords', 200, 50, null],
  ['memo.summaryWords', 170, 50, null],
  ['memo.riskTitleWords', 12, 3, null],
  ['limits.whyWords', 20, 5, null],
  ['limits.titleMax', 300, 50, null],
  ['limits.dealNameMax', 120, 40, 255],
  ['limits.folderLabelMax', 60, 20, 255],
  ['limits.undoKept', 200, 50, null],
  ['limits.auditEntries', 200, 10, null],
  ['limits.folderChatsKept', 30, 5, null],
  ['limits.openPdfsKept', 20, 1, null],
  ['limits.historyTurns', 6, 1, null],
];

const at = (c: Control, path: string): unknown => {
  const [group, key] = path.split('.');
  return (c as unknown as Record<string, Record<string, unknown>>)[group][key];
};
const withValue = (path: string, value: unknown, pair = true): Control => {
  const [group, key] = path.split('.');
  const copy = structuredClone(control) as unknown as Record<string, Record<string, unknown>>;
  copy[group][key] = value;
  if (pair && typeof value === 'number' && value >= 1) {
    for (const cache of ['searchMemo', 'briefCache']) {
      if (key === `${cache}Max`) copy.limits[`${cache}Kept`] = 1;
      if (key === `${cache}Kept`) copy.limits[`${cache}Max`] = value;
    }
  }
  return copy as unknown as Control;
};

const GROUPS = [['retries', RETRIES], ['batch', BATCHES], ['writing and keeping', WRITES_AND_KEEPS]] as const;
describe.each(GROUPS)('the %s limits in the control file', (_name, limits) => {
  it.each(limits)('%s ships as %i, with a note', (path, shipped) => {
    expect(at(control, path)).toBe(shipped);
    expect(notes[path]).toMatch(/\S/);
  });
  it.each(limits)('%s takes its smallest value and its largest', (path, _shipped, min, max) => {
    expect(checkControl(withValue(path, min))).toEqual([]);
    expect(checkControl(withValue(path, max ?? 1_000_000_000))).toEqual([]);
  });
  it.each(limits)('%s refuses a value below its least, and above its most if any', (path, _shipped, min, max) => {
    const refused = max === null ? [min - 1, 0.5, Number.NaN] : [min - 1, max + 1];
    for (const value of refused) {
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
    expect(problems[0]).toMatch(/^limits\.pagesCounted must be a whole number from 1\./);
  });
});

describe('the launcher deadline', () => {
  it('ships as five minutes, with a note', () => {
    expect(control.timings.hostStart).toBe(5 * MINUTE);
    expect(notes['timings.hostStart']).toMatch(/\S/);
  });

  it('allows both start-up model waits to expire before the launcher deadline', () => {
    const boundary = 2 * control.timings.modelWait;
    expect(checkControl(withValue('timings.hostStart', boundary))).toEqual([
      'timings.hostStart must exceed twice timings.modelWait.',
    ]);
    expect(checkControl(withValue('timings.hostStart', boundary + 1))).toEqual([]);
  });

  it('refuses a value below the timer floor', () => {
    expect(checkControl(withValue('timings.hostStart', 5 * SECOND - 1))).toEqual([
      expect.stringMatching(/^timings\.hostStart must be/),
    ]);
  });
});

it('ships the busy-file retry schedule with a note', () => {
  expect(control.timings.busyFileWaits).toEqual([25, 50, 100, 200, 300, 400]);
  expect(notes['timings.busyFileWaits']).toMatch(/\S/);
});

it.each([[], [7, 3], [TIMER_MAX]].map((waits) => ({ waits })))('accepts busy-file schedule $waits', ({ waits }) => {
  expect(checkControl(withValue('timings.busyFileWaits', waits))).toEqual([]);
});

it.each([
  ['a wait above the timer limit', [25, 2 ** 31]],
  ['a non-list value', 25],
  ['a sparse list', Array(1)],
  ['a string', '25'],
  ['a zero wait', [0]],
  ['a negative wait', [-1]],
  ['a fractional wait', [1.5]],
])('rejects a busy-file retry schedule with %s', (_case, busyFileWaits) => {
  const changed = structuredClone(control);
  Object.assign(changed.timings, { busyFileWaits });
  expect(checkControl(changed)).toEqual([
    'timings.busyFileWaits must list whole millisecond delays from 1 to 2,147,483,647.',
  ]);
});

it.each(['searchMemo', 'briefCache'])('rejects a %s keep count above its trigger', (cache) => {
  const trigger = at(control, `limits.${cache}Max`) as number;
  expect(checkControl(withValue(`limits.${cache}Kept`, trigger + 1, false))).toEqual([
    `limits.${cache}Kept must not exceed limits.${cache}Max.`,
  ]);
});
