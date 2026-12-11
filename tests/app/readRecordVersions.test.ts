import { processDeadlines } from '../setup/processDeadlines';
// Conflicts and Deleted: the records in two versions and the deleted records (step 3 of the CLI plan).
import { describe, expect, it, vi } from 'vitest';
import { Conflicts, Deleted } from '../../src/app/actions/readRecordVersions';
import { dealFindings, dealQuestions, type ConflictVersion } from '../../src/app/state';
import { largeDeal, make } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

type Made = ReturnType<typeof make>;

const version = (id: string, data: unknown, extra = {}): ConflictVersion => ({
  id, by: 'Pat', from: 'PC A', at: '2026-11-02T10:00:00.000Z', data: data as ConflictVersion['data'],
  raw: { stored: id }, ...extra,
});

async function collect<Row>(read: (page: number) => Promise<{ items: Row[]; pages: number } | undefined>) {
  const first = await read(1);
  const rows = [...(first?.items ?? [])];
  for (let page = 2; page <= (first?.pages ?? 0); page++) rows.push(...((await read(page))?.items ?? []));
  return rows;
}

describe('Conflicts', () => {
  it('lists every record in two versions with the stored versions, at 150 conflicts', async () => {
    const made: Made = make();
    const dealId = await largeDeal(made);
    const state = made.store.get();
    const questions = dealQuestions(state, dealId).slice(0, 100);
    const findings = dealFindings(state, dealId).slice(0, 50);
    for (const question of questions) {
      state.conflicts[question.id] = { kind: 'question', id: question.id, dealId, versions: [
        version('v1', question), version('v2', { ...question, response: 'Other' }, { here: true }),
      ] };
    }
    for (const finding of findings) {
      state.conflicts[finding.id] = { kind: 'finding', id: finding.id, dealId, versions: [
        version('v1', finding), version('v2', null, { deleted: true }),
      ] };
    }
    const rows = await collect(async (page) => {
      const result = await Conflicts.run(made.store, Conflicts.input.parse({ deal: dealId, page }));
      return result.ok ? result.value : undefined;
    });
    expect(rows).toHaveLength(150);
    const first = rows.find((row) => row.recordId === questions[0].id)!;
    expect(first).toMatchObject({ kind: 'question', title: questions[0].text });
    expect(first.versions.map((v) => v.data)).toEqual([{ stored: 'v1' }, { stored: 'v2' }]);
    expect(first.versions[1]).toMatchObject({ here: true, by: 'Pat', from: 'PC A' });
    expect(JSON.stringify(first)).not.toContain('"raw"');
    const gone = rows.find((row) => row.recordId === findings[0].id)!;
    expect(gone.versions[1].deleted).toBe(true);
  });

  it('keeps one kind apart and leaves another deal\'s conflicts out', async () => {
    const made: Made = make();
    const dealId = await largeDeal(made);
    const state = made.store.get();
    const [question] = dealQuestions(state, dealId);
    state.conflicts[question.id] = { kind: 'question', id: question.id, dealId, versions: [version('a', question)] };
    state.conflicts.elsewhere = { kind: 'finding', id: 'elsewhere', dealId: 'other', versions: [version('a', null)] };
    const only = await Conflicts.run(made.store, Conflicts.input.parse({ deal: dealId, kind: 'finding' }));
    expect(only.ok && only.value.total).toBe(0);
    const all = await Conflicts.run(made.store, Conflicts.input.parse({ deal: dealId }));
    expect(all.ok && all.value.items.map((row) => row.recordId)).toEqual([question.id]);
  });
});

describe('Conflicts of the firm checklist', () => {
  it('lists only firm checklist clashes when no deal was chosen', async () => {
    const { store } = make();
    store.get().conflicts.firm = { kind: 'firmList', id: 'firm', dealId: '', versions: [
      version('v1', { name: 'Firm list' }), version('v2', { name: 'Firm list copy' }),
    ] };
    store.get().conflicts.other = { kind: 'finding', id: 'other', dealId: 'outside', versions: [version('v1', null)] };
    const result = await Conflicts.run(store, {});
    expect(result).toMatchObject({ ok: true, value: { total: 1, items: [{ recordId: 'firm' }] } });
  });

  it('lists a firm checklist clash under any deal and filters it by its stored kind', async () => {
    const made: Made = make();
    const dealId = await largeDeal(made);
    made.store.get().conflicts.firm = { kind: 'firmList', id: 'firm', dealId: '', versions: [
      version('v1', { name: 'Firm list' }), version('v2', { name: 'Firm list copy' }, { here: true }),
    ] };
    const result = await Conflicts.run(made.store, Conflicts.input.parse({ deal: dealId, kind: 'firmList' }));
    const listed = result.ok ? result.value.items.map(({ kind, recordId }) => [kind, recordId]) : [];
    expect(listed).toEqual([['firmList', 'firm']]);
  });
});

describe('Deleted', () => {
  it('lists deleted records newest first with each copy a PC kept, leaving out restored ones', async () => {
    const made: Made = make();
    const dealId = await largeDeal(made);
    const state = made.store.get();
    const note = (id: string, kind: 'question' | 'finding', at: string, extra = {}) => ({
      kind, dealId, id, title: `Gone ${id}`, at, actor: 'Pat', snapshot: { id }, ...extra,
    });
    for (let index = 0; index < 120; index++) {
      const id = `del_${index}`;
      const day = String(1 + (index % 28)).padStart(2, '0');
      state.tombstones[id] = note(id, index % 2 ? 'question' : 'finding', `2026-11-${day}T09:00:00.000Z`) as never;
    }
    state.tombstones.del_0 = note('del_0', 'finding', '2026-12-01T09:00:00.000Z', {
      copies: [{ ver: 'c1', from: 'PC B', actor: 'Sam', at: '2026-11-30T09:00:00.000Z', snapshot: { id: 'del_0' } }],
    }) as never;
    const live = dealQuestions(state, dealId)[0];
    state.tombstones[live.id] = note(live.id, 'question', '2026-12-02T09:00:00.000Z') as never;
    const rows = await collect(async (page) => {
      const result = await Deleted.run(made.store, Deleted.input.parse({ deal: dealId, page }));
      return result.ok ? result.value : undefined;
    });
    expect(rows).toHaveLength(121);
    expect(rows.some((row) => row.id === live.id)).toBe(false);
    expect(rows[0]).toMatchObject({ id: 'del_0', kind: 'finding', actor: 'Pat' });
    expect(rows[1]).toMatchObject({ id: 'del_0', copy: 'c1', actor: 'Sam', from: 'PC B' });
    const times = rows.map((row) => row.at);
    expect([...times].sort().reverse()).toEqual(times);
  });

  it('hands back each row\'s text, number, version words and whether it was superseded', async () => {
    const made: Made = make();
    const dealId = await largeDeal(made);
    const state = made.store.get();
    const base = { dealId, at: '2026-11-02T10:00:00.000Z', actor: 'Pat · PC A' };
    state.tombstones.q1 = { ...base, kind: 'question', id: 'q1', title: '', from: 'PC B', edited: true,
      snapshot: { id: 'q1', n: 7, text: 'What is the rate?', response: 'Two percent.' } } as never;
    state.tombstones.f1 = { ...base, at: '2026-11-03T10:00:00.000Z', kind: 'finding', id: 'f1', title: 'Old title',
      snapshot: { id: 'f1', title: 'Snapshot title', body: ['First line.', 'Second line.'] } } as never;
    state.tombstones.f2 = { ...base, kind: 'finding', id: 'f2', title: 'The margin', from: 'PC', snapshot: {
      id: 'f2', title: 'The margin', origin: 'ai',
      body: [['The reset date is unknown.', { absent: true, before: ' ' }]],
      sources: [{ docId: 'report', doc: 'Report.pdf', loc: 'p. 1' }],
    } } as never;
    const result = await Deleted.run(made.store, Deleted.input.parse({ deal: dealId }));
    const rows = result.ok ? result.value.items : [];
    expect(rows.find((row) => row.id === 'f2')).toMatchObject({ detail: 'The reset date is unknown.' });
    expect(result.ok && result.value.counts).toEqual({ finding: 2, question: 1 });
    expect(rows.find((row) => row.id === 'q1')).toMatchObject({
      text: 'What is the rate?', number: '7', detail: 'Two percent.', superseded: true,
    });
    expect(rows.find((row) => row.id === 'f1')).toMatchObject({
      text: 'Snapshot title', superseded: false,
    });
    // version words are given for a version of a record only
    expect(rows.find((row) => row.id === 'f1')).not.toHaveProperty('detail');
  });
  it('says so when nothing is deleted on a deal', async () => {
    const made: Made = make();
    const dealId = await largeDeal(made);
    const result = await Deleted.run(made.store, Deleted.input.parse({ deal: dealId }));
    expect(result.ok && [result.value.total, result.value.lists.length]).toEqual([0, 0]);
    expect(result.ok && result.value.counts).toEqual({ finding: 0, question: 0 });
  });
});
