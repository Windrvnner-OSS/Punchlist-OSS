import { describe, it, expect } from 'vitest';
import { History } from '../../src/app/actions/readAudit';
import { ok, resultValue } from '../../src/domain/result';
import { CreateFinding, EditFinding, ApplyReassessment } from '../../src/app/commands/findings';
import { findingHistory, reassess } from '../../src/app/findings';
import { plainCited } from '../../src/domain/citedValue';
import { dealFindings } from '../../src/app/state';
import { clock, deal, ids, make } from './findingsFixtures';

describe('findings', () => {
  it('chat create binds local markers while human create stays literal', async () => {
    const { store } = make();
    const dealId = await deal(store);
    const sources = [{ doc: 'Report.pdf', loc: 'p. 1', docId: 'doc_report' }];
    const body = ['A [^1] [^2]'];
    for (const origin of ['chat', 'human'] as const) {
      const result = await store.dispatch(CreateFinding, {
        dealId,
        title: origin,
        workstream: 'Legal',
        body,
        sources,
        origin,
      });
      expect(result.ok).toBe(true);
      const finding = dealFindings(store.get(), dealId).find((record) => record.title === origin);
      expect(finding?.body).toEqual(origin === 'chat' ? [['A', { cite: 1, before: ' ' }, ' [^2]']] : body);
      expect(finding?.sources).toEqual(sources);
    }
  });

  it('a detail a person rewrites is their own words, not cited by every source', async () => {
    const { store } = make();
    const dealId = await deal(store);
    const sources = [{ doc: 'Technical advisor report.pdf', loc: 'p. 41', docId: 'doc_ta' }];
    await store.dispatch(CreateFinding, {
      dealId,
      title: 'Availability is optimistic',
      workstream: 'Technical',
      body: ['The advisor assumes 98%. [^1]'],
      sources,
      origin: 'chat',
    });
    const f = dealFindings(store.get(), dealId)[0];
    expect(f.ownWords).toBeUndefined();
    await store.dispatch(EditFinding, {
      dealId,
      findingId: f.id,
      title: f.title,
      workstream: f.workstream,
      body: ['The advisor assumes 98%. I think that is too high.'],
    });
    expect(store.get().findings[f.id].ownWords).toBe(true);
    await store.dispatch(EditFinding, {
      dealId,
      findingId: f.id,
      title: 'Availability looks high',
      workstream: f.workstream,
      body: store.get().findings[f.id].body,
    });
    expect(store.get().findings[f.id].ownWords).toBe(true); // a change to the title alone keeps it
  });

  it('a reassessed human finding keeps its citations, also after a person edits the detail (#288)', async () => {
    const { store } = make();
    const dealId = await deal(store);
    await store.dispatch(CreateFinding, {
      dealId,
      title: 'Rate is high',
      workstream: 'Legal',
      body: ['See footnote [^3].'],
    });
    const f0 = dealFindings(store.get(), dealId)[0];
    const from = {
      body: f0.body,
      reviewed: null,
      sources: f0.sources,
      mark: JSON.stringify([false, '', null]),
      responses: '',
    };
    const source = { doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' };
    const ctx = { at: clock.now(), actor: 'adoe', firm: '', opId: 'op_z', ids };
    const r = ApplyReassessment.plan(
      store.get(),
      {
        dealId,
        findingId: f0.id,
        requestOpId: 'op_x',
        from,
        result: { body: ['The revised rate is 5%. [^1]'], sources: [source] },
      },
      ctx as any,
    );
    expect(r.ok).toBe(true);
    const reassessed = (r as any).value.upserts.find((u: any) => u.kind === 'finding').record;
    expect(reassessed.origin).toBe('human');
    expect(plainCited(reassessed.body[0])).toBe('The revised rate is 5%.');
    expect(plainCited(f0.body[0])).toBe('See footnote [^3].');
    const state = { ...store.get(), findings: { ...store.get().findings, [reassessed.id]: reassessed } };
    const { title, workstream, body, sources } = reassessed;
    const base = { title, workstream, body, sources };
    const edit = EditFinding.input.safeParse({
      dealId,
      findingId: reassessed.id,
      ...base,
      body: [['The revised rate is 5.5%.', { cite: 1, before: ' ' }]],
      base,
    });
    const e = EditFinding.plan(state, edit.data!, { ...ctx, opId: 'op_e' } as any);
    expect(e.ok).toBe(true);
    const edited = (e as any).value.upserts.find((u: any) => u.kind === 'finding').record;
    expect(plainCited(edited.body[0])).toBe('The revised rate is 5.5%.');
    const typed = EditFinding.input.safeParse({
      dealId,
      findingId: reassessed.id,
      ...base,
      body: ['Human note, see footnote [^2]'],
      base,
    });
    const t = EditFinding.plan(state, typed.data!, { ...ctx, opId: 'op_t' } as any);
    const own = (t as any).value.upserts.find((u: any) => u.kind === 'finding').record;
    expect(plainCited(own.body[0])).toBe('Human note, see footnote [^2]');
  });
});

it('leaves historical markers literal when the finding is unavailable', () => {
  const history = findingHistory(
    {
      audit: {
        finding: [
          {
            opId: 'change',
            recordId: 'finding',
            dealId: 'deal',
            at: clock.now(),
            actor: 'reviewer',
            kind: 'reassessed',
            from: ['Date unknown. [^absent] Rate agreed. [^1]'],
            to: ['Date agreed. [^1]'],
          },
        ],
      },
      findings: {},
    },
    'finding',
  );
  expect(history.previous?.text).toBe('Date unknown. [^absent] Rate agreed. [^1]');
});

it('refuses an explicit out-of-range object but not the same text', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const body = ['See [2], [2019] and $[250]. [^1]'];
  const title = 'Terms';
  const workstream = 'Legal';
  const sources = [{ doc: 'Report.pdf', docId: 'report', loc: 'p. 1' }];
  expect(
    (await store.dispatch(CreateFinding, { dealId, title, workstream, body, sources, origin: 'chat' })).ok,
  ).toBe(true);
  const findingId = dealFindings(store.get(), dealId)[0].id;
  const edit = await store.dispatch(EditFinding, {
    dealId,
    findingId,
    title,
    workstream,
    body: [['New text.', { cite: 3 }]],
  });
  expect(edit).toMatchObject({
    ok: false,
    error: { message: 'A citation does not name a source on this finding' },
  });
  expect(store.get().findings[findingId].body).toEqual([['See [2], [2019] and $[250].', { cite: 1, before: ' ' }]]);
  const literal = ['New text. [^3]'];
  expect((await store.dispatch(EditFinding, { dealId, findingId, title, workstream, body: literal })).ok).toBe(
    true,
  );
  expect(store.get().findings[findingId].body).toEqual(literal);
});

it('reassessment replaces the current citation map and keeps old literal history', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const old = 'Earlier clause [^1].';
  const next = 'New clause. [^1]';
  const sources = [{ doc: 'Terms.pdf', docId: 'terms', loc: 'p. 1' }];
  store.services.ai.reassess = async () => ok({ body: [next], sources });
  expect(
    (
      await store.dispatch(CreateFinding, {
        dealId,
        title: 'Terms',
        workstream: 'Legal',
        origin: 'chat',
        body: [old],
      })
    ).ok,
  ).toBe(true);
  const { id } = dealFindings(store.get(), dealId)[0];
  const update = await reassess(store, dealId, id);
  expect(store.get().findings[id]).toMatchObject({
    body: [['New clause.', { cite: 1, before: ' ' }]],
    sources,
  });
  const input = History.input.parse({ deal: dealId, kind: 'finding', record: id });
  const history = resultValue(await History.run(store, input));
  expect(history.items.find((entry) => entry.kind === 'reassessed')).toMatchObject({
    from: [old],
    to: ['New clause.'],
  });
  expect(history.standing?.previous?.text).toBe(old);
  const audit = resultValue(await store.loadAudit(id));
  expect(audit.find((entry) => entry.kind === 'reassessed')).toMatchObject({
    from: [old],
    to: [['New clause.', { cite: 1, before: ' ' }]],
  });
  expect(update?.ok).toBe(true);
  const written = Object.values(store.get().ops).find((op) => op.command === 'ApplyReassessment');
  expect(written?.inverse).toMatchObject({ input: { snapshot: { body: [old], sources: [] } } });
});

async function citedFinding() {
  const { store } = make();
  const dealId = await deal(store);
  const sources = [{ doc: 'A.pdf', docId: 'a', loc: 'p. 1' }];
  const title = 'Terms';
  const workstream = 'Legal';
  expect(
    (
      await store.dispatch(CreateFinding, {
        dealId,
        title,
        workstream,
        body: ['A[^1]', 'B'],
        sources,
        origin: 'chat',
      })
    ).ok,
  ).toBe(true);
  const finding = dealFindings(store.get(), dealId)[0];
  return { store, finding, input: { dealId, findingId: finding.id, title, workstream } };
}

it('plain replacement keeps removed pieces in audit and Undo restores them exactly', async () => {
  const { store, finding, input } = await citedFinding();
  const body = ['B', 'Replacement'];
  const edit = resultValue(await store.dispatch(EditFinding, { ...input, body }));
  expect(finding.body).toEqual([['A', { cite: 1 }], 'B']);
  expect(store.get().findings[finding.id]).toMatchObject({ body, sources: finding.sources });
  const audit = resultValue(await store.loadAudit(finding.id));
  expect(audit.at(-1)).toMatchObject({ kind: 'edited', field: 'body', to: body });
  expect(audit.at(-1)?.from).toEqual(finding.body);
  expect((await store.undo(edit.opId)).ok).toBe(true);
  expect(store.get().findings[finding.id].body).toEqual(finding.body);
});

it('deleting all detail keeps evidence and undo', async () => {
  const { store, finding, input } = await citedFinding();
  const edit = resultValue(await store.dispatch(EditFinding, { ...input, body: [] }));
  expect(store.get().findings[finding.id]).toMatchObject({ body: [], sources: finding.sources });
  const audit = resultValue(await store.loadAudit(finding.id));
  expect(audit.at(-1)).toMatchObject({ field: 'body', from: finding.body, to: [] });
  expect((await store.undo(edit.opId)).ok).toBe(true);
  expect(store.get().findings[finding.id]).toMatchObject({ body: finding.body, sources: finding.sources });
});

it('keeps a typed citation lookalike as a plain string', async () => {
  const { store, finding, input } = await citedFinding();
  const body = ['A [^1]'];
  expect((await store.dispatch(EditFinding, { ...input, body })).ok).toBe(true);
  expect(store.get().findings[finding.id].body).toEqual(body);
});

it('moves an explicit point to another paragraph without duplicating it', async () => {
  const { store, finding, input } = await citedFinding();
  const body = ['A', ['B', { cite: 1 }]];
  expect((await store.dispatch(EditFinding, { ...input, body, base: finding })).ok).toBe(true);
  expect(store.get().findings[finding.id].body).toEqual(body);
});

it('rejects a stale explicit edit when reassessment changes only the sources', async () => {
  const { store, finding, input } = await citedFinding();
  const sources = [{ doc: 'B.pdf', docId: 'b', loc: 'p. 1' }];
  const result = { body: ['A[^1]', 'B'], sources };
  expect((await store.dispatch(ApplyReassessment, { ...input, requestOpId: 'reassess', result })).ok).toBe(true);
  const current = store.get().findings[finding.id];
  expect(current.body).toEqual(finding.body);
  const body = ['A', ['B', { cite: 1 }]];
  expect((await store.dispatch(EditFinding, { ...input, body, base: finding })).ok).toBe(false);
  expect(store.get().findings[finding.id]).toEqual(current);
  expect(
    (
      await store.dispatch(EditFinding, {
        ...input,
        title: 'Revised',
        body: finding.body,
        base: finding,
      })
    ).ok,
  ).toBe(true);
  expect(store.get().findings[finding.id]).toMatchObject({ body: finding.body, sources });
});

it('an appended source preserves observed ordinals but does not authorize new ones', async () => {
  const { store, finding, input } = await citedFinding();
  const ctx = { at: clock.now(), actor: 'reviewer', firm: '', opId: 'edit', ids, commands: new Map() };
  const sources = [...finding.sources, { doc: 'B.pdf', docId: 'b', loc: 'p. 1' }];
  const state = store.get();
  const live = { ...state, findings: { ...state.findings, [finding.id]: { ...finding, sources } } };
  const body = (cite: number) => ['A', ['B', { cite }]];
  const plan = (cite: number, base?: typeof finding) =>
    EditFinding.plan(live, { ...input, body: body(cite), base }, ctx);
  expect(plan(1, finding)).toMatchObject({
    ok: true,
    value: { upserts: [{ record: { sources, body: body(1) } }] },
  });
  expect(plan(2, finding).ok).toBe(false);
  expect(plan(2).ok).toBe(true);
  const reordered = { ...finding, sources: [...sources].reverse() };
  const longer = { ...finding, sources: [...sources, { doc: 'C.pdf', docId: 'c', loc: 'p. 1' }] };
  expect(plan(1, reordered).ok).toBe(false);
  expect(plan(1, longer).ok).toBe(false);
  const unobserved = { title: finding.title, workstream: finding.workstream, body: finding.body };
  expect(EditFinding.plan(live, { ...input, body: body(1), base: unobserved }, ctx).ok).toBe(false);
  expect(EditFinding.plan(live, { ...input, body: ['Replacement'], base: unobserved }, ctx).ok).toBe(true);
});

it('reassessment does not bind an invalid marker to an unread attachment', async () => {
  const { store, finding, input } = await citedFinding();
  const ctx = { at: clock.now(), actor: 'reviewer', firm: '', opId: 'edit', ids, commands: new Map() };
  const source = { doc: 'B.pdf', docId: 'b', loc: 'p. 1' };
  const state = store.get();
  const sources = [...finding.sources, source];
  const live = { ...state, findings: { ...state.findings, [finding.id]: { ...finding, sources } } };
  const from = { sources: finding.sources, body: finding.body, reviewed: null, responses: '', mark: '' };
  const plan = ApplyReassessment.plan(
    live,
    {
      ...input,
      requestOpId: 'read',
      from,
      result: { body: ['Revised [^1] [^2]'], sources: finding.sources },
    },
    ctx,
  );
  const body = [['Revised', { cite: 1, before: ' ' }, ' [^2]']];
  expect(plan).toMatchObject({
    ok: true,
    value: {
      upserts: [{ record: { body, sources } }],
      audit: [{ from: finding.body, to: body }],
      inverse: { input: { snapshot: { sources } } },
    },
  });
});
