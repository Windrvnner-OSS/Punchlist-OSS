import { diligenceQuestions } from '../backend/dealList';
import { processDeadlines } from '../setup/processDeadlines';
// ListQuestions filters, row marks and counts, on a 2,000 question deal (step 3 of the CLI plan).
import { describe, expect, it, vi } from 'vitest';
import { markQaLogSeen } from '../../src/app/qaLog';
import { chained } from '../../src/domain/errors';
import { ListQuestions } from '../../src/app/actions/readQuestions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { dealQuestions, qaWorkstreamChoices } from '../../src/app/state';
import { emptyDeal, make, QUESTIONS } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

const SENDERS = ['Lender A', 'LENDER B', 'Counsel', 'Lender  A'];
const WORKSTREAMS = ['Tax', 'Légal', 'Financing', 'Commercial', ''];
const STATUSES = ['', 'answered', 'closed'] as const;

async function deal() {
  const made = make();
  const dealId = await emptyDeal(made);
  const rows = diligenceQuestions().slice(0, QUESTIONS).map((text, index) => ({
    n: index + 1,
    text,
    askedBy: SENDERS[index % SENDERS.length],
    received: '2026-11-01',
    workstream: WORKSTREAMS[index % WORKSTREAMS.length],
    priority: 'High' as const,
    response: STATUSES[index % STATUSES.length] ? 'Yes, with consent' : '',
    respondedBy: '',
    responded: '',
    status: STATUSES[index % STATUSES.length],
  }));
  const imported = await made.store.dispatch(ImportQuestions, { dealId, rows });
  expect(imported.ok, JSON.stringify(imported)).toBe(true);
  return { made, dealId };
}

async function list(made: ReturnType<typeof make>, dealId: string, filter: object = {}, page = 1) {
  const result = await ListQuestions.run(made.store, ListQuestions.input.parse({ deal: dealId, page, ...filter }));
  if (!result.ok) throw chained(result.error.message, result.error);
  return result.value;
}

describe('ListQuestions filters', () => {
  it('lists every question when no filter is given and counts them by status', async () => {
    const { made, dealId } = await deal();
    const all = await list(made, dealId);
    const rows = dealQuestions(made.store.get(), dealId);
    expect(all.total).toBe(QUESTIONS);
    expect(all.counts.all).toBe(QUESTIONS);
    for (const status of ['open', 'answered', 'closed'] as const) {
      expect(all.counts[status]).toBe(rows.filter((question) => question.status === status).length);
    }
  });

  it('filters by status and pages the filtered rows, leaving the status counts alone', async () => {
    const { made, dealId } = await deal();
    const open = await list(made, dealId, { status: 'open' });
    const expected = dealQuestions(made.store.get(), dealId).filter((question) => question.status === 'open');
    expect(open.total).toBe(expected.length);
    expect(open.items.every((question) => question.status === 'open')).toBe(true);
    expect(open.counts.answered).toBeGreaterThan(0);
    const last = await list(made, dealId, { status: 'open' }, open.pages);
    expect(last.items.at(-1)?.id).toBe(expected.at(-1)?.id);
  });

  it('filters by sender under the name rule: capitals and accents ignored, spaces count', async () => {
    const { made, dealId } = await deal();
    const lower = await list(made, dealId, { from: 'lender a' });
    expect(lower.total).toBe(QUESTIONS / SENDERS.length);
    expect(lower.items.every((question) => question.askedBy === 'Lender A')).toBe(true);
    expect((await list(made, dealId, { from: 'Lender  A' })).total).toBe(QUESTIONS / SENDERS.length);
    expect((await list(made, dealId, { from: 'LenderA' })).total).toBe(0);
  });

  it("filters by workstream under the name rule, and counts stay the deal's, as the tabs show them", async () => {
    const { made, dealId } = await deal();
    const legal = await list(made, dealId, { workstream: 'legal', from: 'counsel' });
    const rows = dealQuestions(made.store.get(), dealId);
    const want = rows.filter((question) => question.askedBy === 'Counsel' && question.workstream === 'Légal');
    expect(legal.total).toBe(want.length);
    expect(legal.counts.all).toBe(rows.length);
  });

  it('filters by phrases from a word start in the question, response, asker or number', async () => {
    const { made, dealId } = await deal();
    const withResponse = QUESTIONS - Math.ceil(QUESTIONS / STATUSES.length);
    expect((await list(made, dealId, { text: 'with consent' })).total).toBe(withResponse);
    expect((await list(made, dealId, { text: 'conf' })).total).toBe(QUESTIONS);
    expect((await list(made, dealId, { text: 'onfirm:' })).total).toBe(0);
  });

  it('marks two questions of one number and lists the rows by number', async () => {
    const { made, dealId } = await deal();
    const rows = dealQuestions(made.store.get(), dealId);
    const twin = { ...rows[4], id: 'q_twin', text: 'A twin' };
    made.store.get().questions[twin.id] = twin;
    const page = await list(made, dealId, { text: 'twin' });
    expect(page.items.map((question) => question.marks.sameNumber)).toEqual([true]);
    const five = await list(made, dealId, { text: '5' });
    expect(five.items.filter((question) => question.n === 5).map((question) => question.marks.sameNumber))
      .toEqual([true, true]);
  });

  it('keeps a question in two versions under either version status and counts it as versions', async () => {
    const { made, dealId } = await deal();
    const state = made.store.get();
    const rows = dealQuestions(state, dealId).slice(0, 120);
    for (const question of rows) {
      const version = (status: string) => ({ id: `v_${question.id}_${status}`, by: 'x', from: 'pc', at: '2026-11-02',
        here: false, deleted: false, data: { ...question, status } });
      state.conflicts[question.id] = {
        kind: 'question', versions: [version('open'), version('closed')],
      } as never;
    }
    const versions = await list(made, dealId, { status: 'versions' });
    expect(versions.total).toBe(120);
    expect(versions.counts.versions).toBe(120);
    expect(versions.items[0].marks.versions).toBe('Two versions');
    const closedIds = new Set((await collect(made, dealId, { status: 'closed' })).map((question) => question.id));
    expect(rows.every((question) => closedIds.has(question.id))).toBe(true);
  });

  it('gives what the log\'s change replaced beside the changed fields, until the row is seen', async () => {
    const { made, dealId } = await deal();
    const state = made.store.get();
    const [first, second] = dealQuestions(state, dealId);
    const changed = { [first.id]: { response: 'Awaiting counsel', priority: 'Low' } };
    state.deals[dealId].qaLogs = [{ last: { at: '2026-11-03', version: 'op_update', changed } } as never];
    const marks = async (id: string) => (await list(made, dealId)).items.find((row) => row.id === id)?.marks;
    expect(await marks(first.id)).toMatchObject({
      changed: ['response', 'priority'], was: { response: 'Awaiting counsel', priority: 'Low' },
    });
    expect((await marks(second.id))?.was).toEqual({});
    expect(markQaLogSeen(made.store, first.id)).toMatchObject({ ok: true });
    const seen = await marks(first.id);
    expect([seen?.changed, seen?.was]).toEqual([[], {}]);
  });

  it('refreshes question marks when the deal record changes without changing local seen marks', async () => {
    const { made, dealId } = await deal();
    const state = made.store.get();
    const [first] = dealQuestions(state, dealId);
    const marks = async () => (await list(made, dealId)).items.find((row) => row.id === first.id)?.marks;
    expect((await marks())?.was).toEqual({});

    const changed = { [first.id]: { response: 'Awaiting agreement' } };
    const log = { last: { at: '2026-11-03', version: 'op_later', changed } } as never;
    state.deals[dealId] = { ...state.deals[dealId], qaLogs: [log] };

    expect(await marks()).toMatchObject({ changed: ['response'], was: { response: 'Awaiting agreement' } });
  });

  it('returns the workstream choices and how many listed questions each sender asked', async () => {
    const { made, dealId } = await deal();
    const result = await ListQuestions.run(made.store, ListQuestions.input.parse({ deal: dealId, from: 'COUNSEL' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const asked = dealQuestions(made.store.get(), dealId).filter((question) => question.askedBy === 'Counsel');
    expect(result.value.askers).toEqual([{ name: 'Counsel', count: asked.length }]);
    expect(result.value.workstreams).toEqual(qaWorkstreamChoices(dealQuestions(made.store.get(), dealId)));
    expect(result.value.workstreams.at(-1)).toBe('No workstream');
  });
});

async function collect(made: ReturnType<typeof make>, dealId: string, filter: object) {
  const first = await list(made, dealId, filter);
  const rows = [...first.items];
  for (let page = 2; page <= first.pages; page++) rows.push(...(await list(made, dealId, filter, page)).items);
  return rows;
}
