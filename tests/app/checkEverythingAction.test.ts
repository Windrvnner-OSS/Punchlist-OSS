import { diligenceQuestions } from '../backend/dealList';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// Check everything is an action: it runs through the one catalog and returns the check's summary as data (#1624).
import { expectOk } from '../expectOk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '../../src/cli/output';
import { CATALOG } from '../fixtures/catalogEntries';
import { CheckEverything, CHECK_RUNNING } from '../../src/app/actions/checkEverything';
import { CreateFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { showCheckSummary } from '../../src/app/checking';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession, mockFirstPass, type MockOptions } from '../adapters/mocks';
import { memRepo } from '../adapters/memRepo';
import { dealFindings } from '../../src/app/state';
import type { Failure, Result } from '../../src/domain/result';
import type { ChecklistRow, CheckSummary } from '../../src/ports';

vi.setConfig(processDeadlines('testTimeout'));

let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 16, 0, 0, tick++)).toISOString() };
let seq = 0;
const ids = { next: (prefix: string) => `${prefix}_01HXXXXXXXXXXXXXXXXV${String(seq++).padStart(6, '0')}` };
const FINDINGS = 150;
const MARKED = 120;
const QUESTIONS = 2000;

function make(ai: Record<string, unknown> = {}) {
  const opts: MockOptions = { latency: [0, 0] };
  const repo = memRepo(clock.now);
  const store = new Store({
    repo,
    ai: { ...mockAi(opts, repo), ...ai } as any,
    docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return { store, repo, opts };
}

/** The rows of a Q&A log with `QUESTIONS` distinct questions. */
const wording = diligenceQuestions();
const questionRows = () => Array.from({ length: QUESTIONS }, (_, index) => ({
  n: index + 1,
  text: wording[index],
  askedBy: 'Counsel',
  received: '2026-11-01',
  workstream: 'Financing',
  priority: 'High',
  response: '',
  respondedBy: '',
  responded: '',
  status: '',
} as const));

/**
 * A deal that has had its first pass (which brings its checklist) and then carries `FINDINGS` more open findings and
 * `QUESTIONS` imported questions, as a large data room does.
 */
async function largeDeal(made: ReturnType<typeof make>) {
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(made.store.get().deals)[0].id;
  await mockFirstPass(made.repo, dealId, made.opts);
  await made.store.loadDeal(dealId);
  for (let i = 0; i < FINDINGS; i++) {
    const input = { dealId, title: `Finding ${i}`, workstream: 'Legal' };
    await made.store.dispatch(CreateFinding, input, { quiet: true });
  }
  const imported = await made.store.dispatch(ImportQuestions, { dealId, rows: questionRows() });
  expectOk(imported);
  return dealId;
}

it('does not start the check after the folder look failed', async () => {
  let checks = 0;
  const made = make({ checkAll: async () => {
    checks++;
    return { ok: true, value: SUMMARY };
  } });
  const dealId = await largeDeal(made);
  const error = { kind: 'failed', message: 'The server would not list the room', cause: 'EIO listing Legal' } as const;
  made.store.services.docs.freshen = async () => ({ ok: false, error });
  const result = await CheckEverything.run(made.store, { dealId });
  expect(result).toMatchObject({ ok: false, error: { cause: expect.stringContaining('EIO listing Legal') } });
  expect(checks).toBe(0);
});

it('keeps the indexing diagnostic when the folder look started a run that stopped', async () => {
  let checks = 0;
  const made = make({ checkAll: async () => {
    checks++;
    return { ok: true, value: SUMMARY };
  } });
  const dealId = await largeDeal(made);
  made.store.services.docs.freshen = async () => ({ ok: true, value: 'running' });
  made.store.services.docs.poll = async () => ({
    ok: true, value: { folders: [], log: [], done: false, stopped: true, why: 'EIO while listing Legal' },
  });
  const result = await CheckEverything.run(made.store, { dealId });
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('EIO while listing Legal') } });
  expect(checks).toBe(0);
});

const refusal = (result: { ok: boolean; error?: Failure }) => (result.ok ? null : result.error);
const SUMMARY: CheckSummary = {
  at: '2026-11-09T16:00:00.000Z',
  checklistItems: 4,
  itemsInRound: 4,
  findingsInRound: 3,
  toReassess: 1,
  newFindings: 2,
  sample: null,
  offerDeep: false,
};

const UNREAD_PATHS = [
  'Room/Reports',
  'Room/Reports 1',
  'Room/Reports 10',
  'Room/Reports 100',
  'Room/Reports 101',
  'Room/Reports 102',
  'Annex/Reports 102',
];
const UNREAD_FOLDERS = UNREAD_PATHS.map((path, index) => ({
  id: `folder-${index + 1}`,
  path: `/saved/deal/${path}`,
}));
const UNREAD_SUMMARY = UNREAD_FOLDERS.map((entry, index) => ({ ...entry, noticePath: UNREAD_PATHS[index] }));

/**
 * A stand-in check that counts what the deal holds: the rows of its checklist and its open findings. It does not read
 * the 2,000 questions (a check of everything works from the checklist and the findings); the deal holds them
 * all the same.
 */
function countingCheck(made: { store: Store }, seen: unknown[] = []) {
  return async (input: { dealId: string; deep?: boolean; only?: 'left' }): Promise<Result<CheckSummary>> => {
    seen.push(input);
    const checklist = await made.store.services.ai.checklist!(input.dealId);
    const open = dealFindings(made.store.get(), input.dealId).filter((finding) => finding.status === 'open');
    const items = checklist.ok ? checklist.value.length : -1;
    return {
      ok: true,
      value: {
        ...SUMMARY,
        checklistItems: items,
        itemsInRound: items,
        findingsInRound: open.length,
        toReassess: open.length,
        newFindings: 0,
      },
    };
  };
}

/** The failed check as the CLI shows it, in text and JSON: exit 1, the recovery command, every folder ID and path. */
function expectFailureRendered(result: Result<unknown>) {
  for (const format of ['text', 'json'] as const) {
    const rendered = render('check', null, result as Result<never>, format);
    expect(rendered.code).toBe(1);
    expect(rendered.text).toContain('punchlist check');
    for (const { id, path } of UNREAD_FOLDERS) {
      expect(rendered.text).toContain(id);
      expect(rendered.text).toContain(path);
    }
    if (format === 'json') {
      expect(JSON.parse(rendered.text)).toMatchObject({
        ok: false,
        error: { code: 'failed', unreadFolders: UNREAD_FOLDERS },
      });
    }
  }
}

afterEach(() => { delete (globalThis as any).__check; });

describe('the check everything action', () => {
  it('is in the catalog as an action that the window does not ask about', () => {
    const found = CATALOG.find((entry) => entry.name === 'CheckEverything');
    expect(found).toBe(CheckEverything);
    expect(found).toMatchObject({ kind: 'action', confirms: false });
  });

  it('fails on every run with unread folders and reports every folder ID and path', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const rows = await made.store.services.ai.checklist!(dealId);
    expectOk(rows);
    made.store.services.ai.checkAll = async () => ({ ok: true, value: SUMMARY });
    expectOk(await CheckEverything.run(made.store, { dealId }));

    made.store.services.ai.checkAll = async () => ({
      ok: true,
      value: { ...SUMMARY, at: null, unread: UNREAD_SUMMARY },
    });
    for (const run of [1, 2]) {
      const result = await CheckEverything.run(made.store, { dealId });
      expect(result, `run ${run}`).toMatchObject({
        ok: false,
        error: {
          kind: 'failed',
          reason: 'incomplete',
          message: 'Not complete: the folders Room/Reports, Room/Reports 1, Room/Reports 10, '
            + 'Room/Reports 100, Room/Reports 101 and 2 more could not be opened. 1 to update, 2 new findings',
          unreadFolders: UNREAD_FOLDERS,
          standing: rows.value,
        },
      });
      if (result.ok) throw new Error('Expected an incomplete check failure');
      expectFailureRendered(result);
      expect(made.store.get().checks[dealId]).toMatchObject({ at: SUMMARY.at, failedAt: null });
    }
  });

  it.each([
    { items: 2, findings: 0, omitted: '2 checklist items' },
    { items: 0, findings: 1, omitted: '1 finding' },
  ])('fails with $omitted unchecked and keeps the work left to check', async ({ items, findings, omitted }) => {
    const unchecked = { items, findings };
    const made = make({ checkAll: async () => ({ ok: true, value: { ...SUMMARY, at: null, unchecked } }) });
    const dealId = await largeDeal(made);
    const result = await CheckEverything.run(made.store, { dealId });

    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: 'failed',
        reason: 'incomplete',
        message: `Not complete: ${omitted} could not be checked: 1 to update, 2 new findings`,
        unreadFolders: [],
        unchecked,
        standing: expect.any(Array),
        summary: expect.objectContaining({
          checklistItems: SUMMARY.checklistItems,
          itemsInRound: SUMMARY.itemsInRound,
          findingsInRound: SUMMARY.findingsInRound,
          offerDeep: SUMMARY.offerDeep,
        }),
      },
    });
    expect(made.store.get().checks[dealId]).toMatchObject({ at: null, failedAt: null, left: unchecked });
  });

  it('keeps the unread folder progress notice compact', () => {
    const { store } = make();
    showCheckSummary(store, { ...SUMMARY, at: null, unread: UNREAD_SUMMARY });

    expect(store.get().ui.toasts.at(-1)).toMatchObject({
      text: 'Not complete · 7 folders could not be opened',
      more: expect.stringContaining('Room/Reports 101 and 2 more could not be opened'),
    });
    expect(store.get().ui.toasts.at(-1)?.more).not.toContain('/saved/deal/');
  });

  it('returns the summary as data for a deal with 2,000 questions, a checklist and 150 more findings', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    expect(Object.keys(made.store.get().questions).length).toBeGreaterThanOrEqual(QUESTIONS);
    const rows = await made.store.services.ai.checklist!(dealId);
    expect(rows.ok && rows.value.length).toBeGreaterThan(0);
    const open = dealFindings(made.store.get(), dealId).filter((finding) => finding.status === 'open').length;
    expect(open).toBeGreaterThanOrEqual(FINDINGS);
    made.store.services.ai.checkAll = countingCheck(made);
    const result = await CheckEverything.run(made.store, { dealId });
    expectOk(result);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      itemsInRound: rows.ok ? rows.value.length : -1,
      findingsInRound: open,
      toReassess: open,
      standing: rows.ok ? rows.value : undefined,
    });
    expect(result.value.newFindings).toBe(0);
    expect(typeof result.value.at).toBe('string');
    expect(made.store.get().checks[dealId].busy).toBeUndefined();
  });

  it.each([501, 2_000])('returns every checklist row for a whole check of %i items', async (count) => {
    const made = make();
    const dealId = await largeDeal(made);
    const rows = Array.from({ length: count }, (_, index): ChecklistRow => ({
      id: `item-${index + 1}`,
      text: `Review the borrower obligations under clause ${index + 1} of the credit agreement`,
      result: 'satisfied',
      docs: [{ docId: 'credit-agreement', name: 'Credit Agreement.pdf' }],
      sources: [{ docId: 'credit-agreement', doc: 'Credit Agreement.pdf', loc: `p. ${index + 1}` }],
    }));
    vi.spyOn(made.store.services.ai, 'checkAll').mockResolvedValue({
      ok: true,
      value: { ...SUMMARY, checklistItems: count, itemsInRound: count },
    });
    const read = vi.spyOn(made.store.services.ai, 'checklist').mockImplementation(async () => {
      expect(made.store.get().checks[dealId].busy).toBeUndefined();
      return { ok: true, value: rows };
    });

    const result = await CheckEverything.run(made.store, { dealId });

    expect(result.ok && result.value.standing).toEqual(rows);
    expect(read).toHaveBeenCalledExactlyOnceWith(dealId);
  });

  it('returns the checklist read failure unchanged after a whole check', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const failure = { kind: 'unreachable', message: 'The checklist could not be read' } as const;
    made.store.services.ai.checklist = async () => ({ ok: false, error: failure });

    expect(refusal(await CheckEverything.run(made.store, { dealId }))).toEqual(failure);
    expect(made.store.get().checks[dealId].busy).toBeUndefined();
  });

  it('names the unread folders and keeps the checklist read failure as the cause when both happen', async () => {
    const unread = UNREAD_SUMMARY;
    const made = make({ checkAll: async () => ({ ok: true, value: { ...SUMMARY, at: null, unread } }) });
    const dealId = await largeDeal(made);
    made.store.services.ai.checklist = async () => ({ ok: false, error: { kind: 'unreachable', message: 'offline' } });

    expect(await CheckEverything.run(made.store, { dealId })).toMatchObject({
      ok: false,
      error: {
        kind: 'failed',
        reason: 'incomplete',
        message: expect.stringContaining('Not complete: the folders Room/Reports'),
        unreadFolders: UNREAD_FOLDERS,
        cause: 'offline',
      },
    });
  });

  it('marks findings for reassessment on the mock backend and reports how many', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const open = dealFindings(made.store.get(), dealId).filter((finding) => finding.status === 'open').length;
    (globalThis as any).__check = { mark: MARKED };
    const result = await CheckEverything.run(made.store, { dealId });
    expect(result.ok && result.value).toMatchObject({ findingsInRound: open, toReassess: MARKED, newFindings: 0 });
  });

  it('rechecks chosen items only: returns their rows and leaves the last check of the deal alone', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    await CheckEverything.run(made.store, { dealId });
    const recorded = { ...made.store.get().checks[dealId] };
    const rows = await made.store.services.ai.checklist!(dealId);
    const chosen = rows.ok ? rows.value.slice(0, 2).map((row) => row.id) : [];
    expect(chosen).toHaveLength(2);
    const running = CheckEverything.run(made.store, { dealId, items: chosen });
    expect(made.store.get().checks[dealId].busy).toBe('deep');
    const again = await CheckEverything.run(made.store, { dealId, items: chosen });
    expect(refusal(again)).toMatchObject({ kind: 'rejected', message: CHECK_RUNNING });
    const result = await running;
    expect(result.ok && result.value).toMatchObject({ itemsInRound: 2, findingsInRound: 0 });
    expect(result.ok && result.value).toMatchObject({ standing: chosen.map((id) => ({ id })) });
    const after = made.store.get().checks[dealId];
    expect(after.busy).toBeUndefined();
    expect({ at: after.at, offerDeep: after.offerDeep, left: after.left }).toEqual(
      { at: recorded.at, offerDeep: recorded.offerDeep, left: recorded.left });
  });

  it('fails a recheck of 2,000 chosen items that leaves some unchecked, as a whole check does', async () => {
    const unchecked = { items: 150, findings: 0 };
    const made = make({ checkAll: async () => ({ ok: true, value: { ...SUMMARY, at: null, unchecked } }) });
    const dealId = await largeDeal(made);
    const rows = Array.from({ length: 2_000 }, (_, index): ChecklistRow => ({
      id: `item-${index + 1}`, text: `Review clause ${index + 1} of the credit agreement`,
      result: 'unsettled', docs: [],
    }));
    made.store.services.ai.checklist = async () => ({ ok: true, value: rows });
    const chosen = rows.map((row) => row.id);
    const result = await CheckEverything.run(made.store, { dealId, items: chosen });
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: 'failed',
        reason: 'incomplete',
        message: 'Not complete: 150 checklist items could not be checked: 1 to update, 2 new findings',
        unchecked,
        unreadFolders: [],
        standing: rows,
      },
    });
    for (const format of ['text', 'json'] as const) {
      expect(render('check', null, result as Result<never>, format).code).toBe(1);
    }
    // the deal is free again, and no check of the deal was recorded or marked as leaving items out
    expect(made.store.get().checks[dealId].busy).toBeUndefined();
    expect(made.store.get().checks[dealId]).toEqual({ at: null, offerDeep: null });
    const again = await CheckEverything.run(made.store, { dealId, items: chosen });
    expect(refusal(again)).toMatchObject({ reason: 'incomplete' }); // not refused as still running
  });

  it('names advice that fits what an incomplete check left out', () => {
    const left: Failure = {
      kind: 'failed', reason: 'incomplete', message: 'Not complete: 2 checklist items could not be checked',
      unreadFolders: [], unchecked: { items: 2, findings: 0 },
    };
    const folders = { ...left, unreadFolders: UNREAD_FOLDERS };
    const unchecked = render('check', null, { ok: false, error: left }, 'text').text;
    expect(unchecked).not.toContain('folder');
    expect(unchecked).toContain('Run the same check again');
    expect(unchecked).not.toContain('--only-left');
    expect(render('check', null, { ok: false, error: folders }, 'text').text).toContain('folder');
  });

  it('does not report a recheck as done when the rows of the chosen items cannot be read', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const rows = await made.store.services.ai.checklist!(dealId);
    const chosen = rows.ok ? rows.value.slice(0, 2).map((row) => row.id) : [];
    made.store.services.ai.checklist = async () => ({ ok: false, error: { kind: 'unreachable', message: 'offline' } });
    const result = await CheckEverything.run(made.store, { dealId, items: chosen });
    expect(refusal(result)).toMatchObject({ kind: 'unreachable' });
    expect(made.store.get().checks[dealId].busy).toBeUndefined();
  });

  it('refuses to recheck items together with a deep check or the rest of one', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const deep = await CheckEverything.run(made.store, { dealId, items: ['i'], deep: true });
    expect(refusal(deep)).toMatchObject({ kind: 'rejected' });
    const left = await CheckEverything.run(made.store, { dealId, items: ['i'], onlyLeft: true });
    expect(refusal(left)).toMatchObject({ kind: 'rejected' });
    expect(made.store.get().checks[dealId]?.busy).toBeUndefined();
  });

  it('marks the check deep when asked for the deep one', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const running = CheckEverything.run(made.store, { dealId, deep: true });
    expect(made.store.get().checks[dealId].busy).toBe('deep');
    const result = await running;
    expect(result.ok && result.value.sample).toBeNull();
  });

  it('refuses a second check on the deal while one is running, and starts nothing', async () => {
    const seen: unknown[] = [];
    const made = make();
    made.store.services.ai.checkAll = async (input) => {
      seen.push(input);
      return { ok: true, value: SUMMARY };
    };
    const dealId = await largeDeal(made);
    const first = CheckEverything.run(made.store, { dealId });
    const second = await CheckEverything.run(made.store, { dealId });
    expect(refusal(second)).toEqual({ kind: 'rejected', reason: 'busy', message: CHECK_RUNNING });
    expectOk(await first);
    expect(seen).toHaveLength(1);
  });

  it('passes a lost connection through unchanged', async () => {
    const lost = { kind: 'unreachable', message: 'The model service cannot be reached' } as const;
    const made = make({ checkAll: async () => ({ ok: false, error: lost }) });
    const dealId = await largeDeal(made);
    expect(refusal(await CheckEverything.run(made.store, { dealId }))).toEqual(lost);
  });

  it('refuses when the backend has no check', async () => {
    const made = make({ checkAll: undefined });
    const dealId = await largeDeal(made);
    expect(refusal(await CheckEverything.run(made.store, { dealId }))).toMatchObject({
      kind: 'rejected', reason: 'unavailable',
    });
    expect(made.store.get().checks[dealId]?.busy).toBeUndefined();
  });

  it('leaves no check running when the backend throws, and a later check can run', async () => {
    let calls = 0;
    const made = make();
    made.store.services.ai.checkAll = async () => {
      calls++;
      if (calls === 1) throw new Error('boom');
      return { ok: true, value: SUMMARY };
    };
    const dealId = await largeDeal(made);
    expect(refusal(await CheckEverything.run(made.store, { dealId }))).toEqual({ kind: 'failed', message: 'boom' });
    expect(made.store.get().checks[dealId].busy).toBeUndefined();
    expectOk(await CheckEverything.run(made.store, { dealId }));
  });

  it('leaves no check running when the backend throws on the window path', async () => {
    const made = make();
    made.store.services.ai.checkAll = async () => {
      throw new Error('boom');
    };
    const dealId = await largeDeal(made);
    await expect(made.store.checkEverything(dealId)).resolves.toBeUndefined();
    expect(made.store.get().checks[dealId]?.failedAt).toBeTruthy();
    expect(made.store.get().checks[dealId]?.busy).toBeUndefined();
  });

  it('asks the backend for only what was left out when onlyLeft is set, and for everything otherwise', async () => {
    const seen: any[] = [];
    const made = make();
    made.store.services.ai.checkAll = countingCheck(made, seen);
    const dealId = await largeDeal(made);
    await CheckEverything.run(made.store, { dealId, onlyLeft: true });
    await CheckEverything.run(made.store, { dealId, onlyLeft: false });
    await CheckEverything.run(made.store, { dealId });
    expect(seen.map((input) => input.only)).toEqual(['left', undefined, undefined]);
    expect(seen.map((input) => 'only' in input)).toEqual([true, false, false]);
  });

  it('rejects an input that is not a deal id', () => {
    expect(CheckEverything.input.safeParse({}).success).toBe(false);
    expect(CheckEverything.input.safeParse({ dealId: 'd1', deep: 'yes' }).success).toBe(false);
  });
});

describe('the window running the check', () => {
  it('goes from running straight to failed, with no state between, when the check does not finish', async () => {
    const made = make({ checkAll: async () => ({ ok: false, error: { kind: 'failed', message: 'x' } }) });
    const dealId = await largeDeal(made);
    const seen: { busy?: string; failed: boolean }[] = [];
    made.store.subscribe((state) => {
      const check = state.checks[dealId];
      const now = { busy: check?.busy, failed: !!check?.failedAt };
      const last = seen.at(-1);
      if (!last || last.busy !== now.busy || last.failed !== now.failed) seen.push(now);
    });
    await made.store.checkEverything(dealId);
    expect(seen).toEqual([{ busy: 'quick', failed: false }, { busy: undefined, failed: true }]);
  });

  it('starts nothing on a second press while a check runs', async () => {
    const seen: unknown[] = [];
    const made = make();
    made.store.services.ai.checkAll = countingCheck(made, seen);
    const dealId = await largeDeal(made);
    const first = made.store.checkEverything(dealId);
    await made.store.checkEverything(dealId);
    await first;
    expect(seen).toHaveLength(1);
  });
});
