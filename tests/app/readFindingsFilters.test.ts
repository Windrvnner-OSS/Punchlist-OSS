// ListFindings filters, the screen's order, marks and counts (step 3 of the CLI plan).
import { describe, expect, it } from 'vitest';
import { ListFindings } from '../../src/app/actions/readFindings';
import { CreateFinding } from '../../src/app/commands/findings';
import { queueView } from '../../src/app/qaView';
import { dealFindings, groupedFindings } from '../../src/app/state';
import { emptyDeal, make } from './dealKit';

const WORKSTREAMS = ['Tax', 'Légal', 'Commercial'];
const FINDINGS = 400;

async function deal() {
  const made = make();
  const dealId = await emptyDeal(made);
  for (let index = 0; index < FINDINGS; index++) {
    const input = { dealId, title: `Finding ${index}`, workstream: WORKSTREAMS[index % WORKSTREAMS.length] };
    await made.store.dispatch(CreateFinding, input, { quiet: true });
  }
  await made.store.loadDeal(dealId);
  const findings = dealFindings(made.store.get(), dealId);
  findings.forEach((finding, index) => {
    if (index % 5 === 0) finding.status = 'closed';
    if (index % 3 === 0) finding.updated = true;
    if (index % 2 === 0) finding.reviewed = { by: 'Pat', at: '2026-11-02' } as never;
  });
  return { made, dealId };
}

async function collect(made: ReturnType<typeof make>, dealId: string, filter: object = {}) {
  const first = await ListFindings.run(made.store, ListFindings.input.parse({ deal: dealId, ...filter }));
  if (!first.ok) throw new Error(first.error.message);
  const rows = [...first.value.items];
  for (let page = 2; page <= first.value.pages; page++) {
    const next = await ListFindings.run(made.store, ListFindings.input.parse({ deal: dealId, page, ...filter }));
    if (next.ok) rows.push(...next.value.items);
  }
  return { rows, counts: first.value.counts, total: first.value.total };
}

describe('ListFindings filters', () => {
  it('lists in the screen order: grouped by workstream, the ones to update first', async () => {
    const { made, dealId } = await deal();
    const { rows, total } = await collect(made, dealId);
    expect(total).toBe(FINDINGS);
    const screen = groupedFindings(made.store.get(), dealId).findings.map((finding) => finding.id);
    expect(rows.map((finding) => finding.id)).toEqual(screen);
  });

  it('filters by status, reading "to update" as the open findings the documents changed', async () => {
    const { made, dealId } = await deal();
    const all = dealFindings(made.store.get(), dealId);
    const toUpdate = await collect(made, dealId, { status: 'reassess' });
    expect(toUpdate.rows.map((f) => f.id).sort())
      .toEqual(all.filter((f) => f.status === 'open' && f.updated).map((f) => f.id).sort());
    const closed = await collect(made, dealId, { status: 'closed' });
    expect(closed.total).toBe(all.filter((f) => f.status === 'closed').length);
  });

  it("filters by workstream under the name rule and by reviewed, and counts stay the deal's", async () => {
    const { made, dealId } = await deal();
    const all = dealFindings(made.store.get(), dealId);
    const result = await collect(made, dealId, { workstream: 'legal', reviewed: 'yes', status: 'open' });
    const apart = all.filter((f) => f.workstream === 'Légal' && f.reviewed);
    expect(result.total).toBe(apart.filter((f) => f.status === 'open').length);
    expect(result.counts.all).toBe(all.length);
    expect(result.counts.closed).toBe(all.filter((f) => f.status === 'closed').length);
    const unreviewed = await collect(made, dealId, { reviewed: 'no' });
    expect(unreviewed.rows.every((f) => !f.reviewed)).toBe(true);
  });

  it('marks and never hides a finding in two versions, however it is filtered', async () => {
    const { made, dealId } = await deal();
    const state = made.store.get();
    const closed = dealFindings(state, dealId).filter((finding) => finding.status === 'closed').slice(0, 100);
    for (const finding of closed) {
      state.conflicts[finding.id] = { kind: 'finding', versions: [{}, {}] } as never;
    }
    const open = await collect(made, dealId, { status: 'open', workstream: 'Tax' });
    const shown = new Set(open.rows.map((finding) => finding.id));
    const hidden = closed.filter((finding) => finding.workstream === 'Tax');
    expect(hidden.length).toBeGreaterThan(0);
    expect(hidden.every((finding) => shown.has(finding.id))).toBe(true);
    expect(open.rows.find((finding) => finding.id === hidden[0].id)?.marks.versions).toBe(2);
    expect(open.rows.find((finding) => !state.conflicts[finding.id])?.marks.versions).toBe(0);
  });
});

it('matches finding titles in the queue without matching the body or a spelling with different spaces', async () => {
  const made = make();
  const dealId = await emptyDeal(made);
  for (const title of ['Résumé Covenant', 'Résumé  Covenant', 'Unrecorded waiver']) {
    const body = ['The résumé covenant requires consent.'];
    expect((await made.store.dispatch(CreateFinding, { dealId, title, body, workstream: 'Legal' })).ok).toBe(true);
  }
  const { rows } = await collect(made, dealId, { queueText: 'resume covenant' });
  expect(rows.map(({ title }) => title)).toEqual(['Résumé Covenant']);
  const state = made.store.get();
  state.ui.queueSearch = 'resume covenant';
  const shown = queueView(state, { kind: 'finding', dealId, findingId: rows[0].id }).shown;
  expect(shown.map(({ id }) => id)).toEqual(rows.map(({ id }) => id));
  expect((await collect(made, dealId, { queueText: 'resume  covenant' })).rows.map(({ title }) => title))
    .toEqual(['Résumé  Covenant']);
});
