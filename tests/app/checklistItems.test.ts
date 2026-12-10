// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { EditDeal } from '../../src/app/commands/deals';
import { AddDealItems, SetItemsOff } from '../../src/app/commands/checklist';
import { ResolveConflict } from '../../src/app/commands/conflicts';
import { CreateQuestion, SetQuestionsStatus } from '../../src/app/commands/questions';
import { settledQuestions, unresolvedPoints } from '../../src/app/state';
import { AddUnresolved } from '../../src/app/commands/addUnresolved';
import { linkApproval } from '../../src/app/unresolvedLinks';
import { CreateFinding } from '../../src/app/commands/findings';
import { Undo } from '../../src/app/commands/undo';
import { bringIn } from '../../src/app/checklistImport';
import { undoChecklistImport } from '../../src/app/checklistImportUndo';
import { conflictLabel } from '../../src/app/recordLabel';
import { itemId, firmOf } from '../../src/domain/checklist';
import { pc, list, deal, syncAll, itemsOf, settle } from './checklistItemsKit';

describe('the firm’s checklist and each deal’s items', () => {
  it('questions whose item is settled are offered to be closed, closed together, and opened again with one Undo', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const a = await deal(A, 'Proseware');
    const texts = ['Executed direct agreement', 'Insurance is in place', 'Model is audited'];
    expect((await A.store.dispatch(AddDealItems, { dealId: a, items: texts.map((text) => ({ text, from: [{ layer: 'deal' as const, value: '' }] })) })).ok).toBe(true);
    const [direct, insurance, model] = texts.map((t) => itemId(a, t));
    for (const [i, text] of [[direct, 'Provide the executed direct agreement.'], [insurance, 'Confirm the insurance.'], [model, 'Who audited the model?'], [direct, 'Has the direct agreement been amended?']] as const)
      expect((await A.store.dispatch(CreateQuestion, { dealId: a, text, linkedItem: i })).ok).toBe(true);
    await A.store.dispatch(CreateQuestion, { dealId: a, text: 'Tied to nothing' });
    // how the items stand: the direct agreement settled on a page, the insurance a gap, the model not yet checked
    const row = (id: string, text: string, result: any, extra = {}) => ({ id, text, result, docs: [], ...extra });
    const st = { ...A.store.get(), checklists: { [a]: [row(direct, texts[0], 'satisfied', { sources: [{ doc: 'Direct agreement.pdf', docId: 'd1', loc: 'p. 12' }] }), row(insurance, texts[1], 'gap'), row(model, texts[2], 'unchecked')] } };
    const qs = Object.values(st.questions).filter((q) => q.dealId === a).sort((x, y) => x.n - y.n);
    const got = settledQuestions(st, a);
    expect(got.close.map((x) => [x.q.n, x.item, x.where])).toEqual([[1, texts[0], 'Direct agreement.pdf, p. 12'], [4, texts[0], 'Direct agreement.pdf, p. 12']]);
    expect(got.left).toEqual([]);
    // a turned-off item settles nothing: its last result stays in the rows, but it is no longer checked for the deal
    expect(settledQuestions({ ...st, items: { ...st.items, [direct]: { ...st.items[direct], off: true } } }, a).close).toEqual([]);
    // a question in two versions is left out and named, and a closed one is not offered again
    const two = settledQuestions({ ...st, conflicts: { [qs[0].id]: { versions: [{}, {}] } as any } }, a);
    expect(two.close.map((x) => x.q.n)).toEqual([4]); expect(two.left.map((x) => [x.q.n, x.why])).toEqual([[1, 'Two versions: choose one first']]);
    // a satisfied item whose place no longer opens settles nothing (decisions: "satisfied" always rests on a place that opens)
    const nowhere = settledQuestions({ ...st, checklists: { [a]: [row(direct, texts[0], 'satisfied'), row(insurance, texts[1], 'gap'), row(model, texts[2], 'unchecked')] } }, a);
    expect(nowhere.close).toEqual([]); expect(nowhere.left.map((x) => [x.q.n, x.why])).toEqual([[1, 'Its document is no longer here'], [4, 'Its document is no longer here']]);
    // only open questions are offered (mock-up link-qa-settled): an answered one is not
    expect(settledQuestions({ ...st, questions: { ...st.questions, [qs[3].id]: { ...qs[3], status: 'answered' } } }, a).close.map((x) => x.q.n)).toEqual([1]);
    // closing both is one change; Undo opens both again
    const r = await A.store.dispatch(SetQuestionsStatus, { dealId: a, set: got.close.map((x) => ({ questionId: x.q.id, status: 'closed' as const })) }); expect(r.ok).toBe(true);
    expect([qs[0], qs[3]].map((q) => A.store.get().questions[q.id].status)).toEqual(['closed', 'closed']);
    expect(settledQuestions({ ...A.store.get(), checklists: st.checklists }, a).close).toEqual([]);
    expect((await A.store.dispatch(Undo, { opId: (r as any).value.opId })).ok).toBe(true);
    expect([qs[0], qs[3]].map((q) => A.store.get().questions[q.id].status)).toEqual(['open', 'open']);
    // a question that is gone stops the whole change: nothing is closed
    expect((await A.store.dispatch(SetQuestionsStatus, { dealId: a, set: [{ questionId: qs[0].id, status: 'closed' }, { questionId: 'q_01HPRBFXXXXXXXXXXXT9999999', status: 'closed' }] })).ok).toBe(false);
    expect(A.store.get().questions[qs[0].id].status).toBe('open');
  });

  it('a question about a finding is offered to close only once a person has closed the finding, even when a later check settles its item', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const a = await deal(A, 'Proseware');
    expect((await A.store.dispatch(AddDealItems, { dealId: a, items: [{ text: 'Lock-up ratio as agreed', from: [{ layer: 'deal' as const, value: '' }] }] })).ok).toBe(true);
    const item = itemId(a, 'Lock-up ratio as agreed');
    expect((await A.store.dispatch(CreateFinding, { dealId: a, title: 'Lock-up ratio differs',
      workstream: 'Legal' })).ok).toBe(true);
    const f = Object.values(A.store.get().findings).find((x) => x.dealId === a)!;
    await A.store.dispatch(CreateQuestion, { dealId: a, text: 'Which ratio was agreed?', linkedFinding: f.id });
    const rows = { [a]: [{ id: item, text: 'Lock-up ratio as agreed', result: 'satisfied' as const, docs: [], sources: [{ doc: 'x.pdf', docId: 'd1', loc: 'p. 1' }] }] };
    const withItem = (status: 'open' | 'closed') => ({ ...A.store.get(), checklists: rows, findings: { ...A.store.get().findings, [f.id]: { ...f, itemId: item, status } } });
    const open = settledQuestions(withItem('open'), a);
    expect(open.close).toEqual([]); expect(open.left.map((x) => x.why)).toEqual(['Its finding is still open']);
    expect(settledQuestions(withItem('closed'), a).close.map((x) => x.where)).toEqual(['finding closed']);
    // asked from the flagged item, the question carries the item too: the same rule holds
    await A.store.dispatch(CreateQuestion, { dealId: a, text: 'Has the ratio been agreed?', linkedFinding: f.id, linkedItem: item });
    const both = settledQuestions(withItem('open'), a);
    expect(both.close).toEqual([]); expect(both.left.map((x) => x.why)).toEqual(['Its finding is still open', 'Its finding is still open']);
    expect(settledQuestions(withItem('closed'), a).close.map((x) => x.where)).toEqual(['finding closed', 'finding closed']);
    // a checklist that could not be read offers nothing to close
    expect(settledQuestions({ ...withItem('closed'), checklists: { [a]: 'failed' as const } }, a)).toEqual({ close: [], left: [] });
  });

  it('Add all unresolved offers each gap and open finding not asked about, with a likely open question to link, and writes them as one change with one Undo', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const a = await deal(A, 'Proseware');
    const texts = ['Executed direct agreement', 'Insurance advisor final report', 'Model is audited'];
    expect((await A.store.dispatch(AddDealItems, { dealId: a, items: texts.map((text) => ({ text, from: [{ layer: 'deal' as const, value: '' }] })) })).ok).toBe(true);
    const [direct, insurance, model] = texts.map((t) => itemId(a, t));
    expect((await A.store.dispatch(CreateFinding, { dealId: a, title: 'Lock-up ratio differs from the term sheet',
      workstream: 'Legal' })).ok).toBe(true);
    const f = Object.values(A.store.get().findings).find((x) => x.dealId === a)!;
    await A.store.dispatch(CreateQuestion, { dealId: a, text: 'Has the insurance advisor issued its final report yet?' });   // open, unlinked: may already ask the insurance gap
    await A.store.dispatch(CreateQuestion, { dealId: a, text: 'Who audited the model?', linkedItem: model });
    const row = (id: string, text: string, result: any, extra = {}) => ({ id, text, result, docs: [], ...extra });
    const rows = [row(direct, texts[0], 'gap', { need: 'A signed copy of the direct agreement' }), row(insurance, texts[1], 'gap', { need: 'The final report from the insurance advisor' }), row(model, texts[2], 'gap')];
    const st = () => ({ ...A.store.get(), checklists: { [a]: rows } });
    const got = unresolvedPoints(st(), a);
    // the model gap has a question already; the finding and two gaps do not
    expect(got.points.map((p) => [p.kind, p.what])).toEqual([['finding', f.title], ['gap', texts[0]], ['gap', texts[1]]]);
    expect(got.pool.map(({ n }) => n)).toEqual([1]);
    // a turned-off item keeps its last result in the rows, but is not offered (as the Checklist page drops it), nor is a finding raised on it
    const off = (x: ReturnType<typeof st>, id: string) => ({ ...x, items: { ...x.items, [id]: { ...x.items[id], off: true } } });
    expect(unresolvedPoints(off(st(), direct), a).points.map((p) => p.what)).toEqual([f.title, texts[1]]);
    expect(unresolvedPoints({ ...off(st(), direct), findings: { ...st().findings, [f.id]: { ...f, itemId: direct } } }, a).points.map((p) => p.what)).toEqual([texts[1]]);
    // the person keeps two new questions and the link; the store must see the checklist to check the items
    (A.store as any).set(st());
    const [q] = got.pool;
    const point = got.points.find(({ itemId }) => itemId === insurance)!;
    const approval = linkApproval({ q, point });
    const r = await A.store.dispatch(AddUnresolved, {
      dealId: a,
      add: [
        { text: 'Which lock-up ratio was agreed?', workstream: 'Legal', linkedFinding: f.id },
        { text: 'Please provide the executed direct agreement.', linkedItem: direct },
      ],
      link: [{ questionId: q.id, linkedItem: insurance, approval: approval.fingerprint }],
    });
    expect(r.ok).toBe(true);
    const qs = () => Object.values(A.store.get().questions).filter((q) => q.dealId === a).sort((x, y) => x.n - y.n);
    expect(qs().map((q) => [q.n, q.linkedItem?.id ?? null, q.linkedFinding ?? null])).toEqual([[1, insurance, null], [2, model, null], [3, null, f.id], [4, direct, null]]);
    expect(unresolvedPoints(st(), a).points).toEqual([]);
    // the same again is refused, naming the question asked since, and writes nothing
    const again = await A.store.dispatch(AddUnresolved, { dealId: a, add: [{ text: 'Again', linkedItem: direct }], link: [] });
    expect(!again.ok && again.error.message).toBe(`Q4 was asked about “${texts[0]}” since`); expect(qs().length).toBe(4);
    // one point asked twice in a change, or an item a document has settled since, is refused whole
    (A.store as any).set({ ...A.store.get(), checklists: { [a]: [...rows, row('i_x', 'Hedging in place', 'gap'), row('i_y', 'Model is audited (base case)', 'satisfied', { sources: [{ doc: 'm.pdf', docId: 'd2', loc: 'p. 3' }] })] } });
    const twice = await A.store.dispatch(AddUnresolved, { dealId: a, add: [{ text: 'One', linkedItem: 'i_x' }, { text: 'Two', linkedItem: 'i_x' }], link: [] });
    expect(!twice.ok && twice.error.message).toBe('“Hedging in place” is asked about twice in this change');
    const settled = await A.store.dispatch(AddUnresolved, { dealId: a, add: [{ text: 'Audited?', linkedItem: 'i_y' }], link: [] });
    expect(!settled.ok && settled.error.message).toBe('“Model is audited (base case)” is no longer a gap'); expect(qs().length).toBe(4);
    // one Undo takes the new questions back and the link off
    expect((await A.store.dispatch(Undo, { opId: (r as any).value.opId })).ok).toBe(true);
    expect(qs().map((q) => [q.n, q.linkedItem?.id ?? null])).toEqual([[1, null], [2, model]]);
  });

  it('a question asked for an item names it, and only an item of its own deal (linking design, section 6)', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const a = await deal(A, 'Proseware'); const b = await deal(A, 'Wingtip');
    const add = (id: string, text: string) => A.store.dispatch(AddDealItems, { dealId: id, items: [{ text, from: [{ layer: 'deal', value: '' }] }] });
    expect((await add(a, 'Executed direct agreement')).ok && (await add(b, 'Insurance is in place')).ok).toBe(true);
    const mine = itemId(a, 'Executed direct agreement'); const theirs = itemId(b, 'Insurance is in place');
    const r = await A.store.dispatch(CreateQuestion, { dealId: a, text: 'Please provide the executed direct agreement.', linkedItem: mine }); expect(r.ok).toBe(true);
    const q = Object.values(A.store.get().questions).find((x) => x.dealId === a)!;
    expect(q.linkedItem).toEqual({ id: mine });
    // an item of another deal, or none at all, is refused, and nothing is written
    for (const id of [theirs, 'i_000000000000000000000000']) expect((await A.store.dispatch(CreateQuestion, { dealId: a, text: 'Wrong item', linkedItem: id })).ok).toBe(false);
    expect(Object.values(A.store.get().questions).filter((x) => x.dealId === a).length).toBe(1);
    // the link is kept as the record is written and read back on another PC
    const B = pc('Laptop', 'adoe', A.shared);
    await B.store.boot();
    await B.store.loadDeal(a, { gaps: false });
    expect(B.store.get().questions[q.id]?.linkedItem).toEqual({ id: mine });
  });

  it('bringing in the general list adds its items to every deal not Closed, and Undo all takes it back', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const live = await deal(A, 'Proseware'); const closed = await deal(A, 'Wingtip');
    await A.store.dispatch(EditDeal, { dealId: closed, group: 'closed' });
    const r = await bringIn(A.store, list('broad', '', ['Insurance is in place', 'The model is audited.', 'insurance is in place']));
    expect(r.ok && { items: r.value.items, deals: r.value.deals }).toEqual({ items: 2, deals: 1 });
    expect(itemsOf(A, live).map((i) => i.text)).toEqual(['Insurance is in place', 'The model is audited.']);
    expect(itemsOf(A, closed)).toEqual([]);
    expect(firmOf(A.store.get().firmList).lists.map((l) => [l.layer, l.items.length, l.by])).toEqual([
      ['broad', 3, 'adoe'],
    ]);
    expect(await undoChecklistImport(A.store, (r as any).value.opIds)).toMatchObject({ ok: true, value: { left: [] } });
    expect(itemsOf(A, live).map((i) => i.off)).toEqual([true, true]);                      // items are never removed: Undo turns them off
    expect(firmOf(A.store.get().firmList).lists).toEqual([]);
  });

  it('bringing a list in again groups the items a deal already holds as the list now is, turned off or not, and Undo all puts the old grouping back', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const id = await deal(A, 'Proseware');
    await bringIn(A.store, list('broad', '', ['Insurance is in place', 'The model is audited.']));            // a list from before sections
    await A.store.dispatch(SetItemsOff, { dealId: id, off: [itemId(id, 'The model is audited.')] });
    const grouped = { layer: 'broad' as const, name: '', file: 'list.xlsx', fileDate: '', items: [{ text: 'Insurance is in place', section: 'Insurance' }, { text: 'The model is audited.', section: 'Model', subsection: 'Audit' }, { text: 'Taxes are paid', section: 'Tax' }] };
    const r = await bringIn(A.store, grouped); expect(r.ok && { items: r.value.items, deals: r.value.deals }).toEqual({ items: 1, deals: 1 });
    const shown = () => itemsOf(A, id).map((i) => [i.text, i.section ?? null, i.subsection ?? null, i.off]);
    expect(shown()).toEqual([['Insurance is in place', 'Insurance', null, false], ['Taxes are paid', 'Tax', null, false], ['The model is audited.', 'Model', 'Audit', true]]);
    expect(await undoChecklistImport(A.store, (r as any).value.opIds)).toMatchObject({ ok: true, value: { left: [] } });
    expect(shown()).toEqual([['Insurance is in place', null, null, false], ['Taxes are paid', 'Tax', null, true], ['The model is audited.', null, null, true]]);
  });

  it('a new deal starts with the general list, and a new structure adds its list; Undo turns those off and puts the structure back', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    await bringIn(A.store, list('broad', '', ['Insurance is in place']));
    await bringIn(A.store, list('product', 'Warehouse facility', ['Borrowing base is defined', 'Insurance is in place']));
    const id = await deal(A, 'Proseware');
    expect(itemsOf(A, id).map((i) => i.text)).toEqual(['Insurance is in place']);
    const e = await A.store.dispatch(EditDeal, { dealId: id, product: 'wárehouse facility' }); expect(e.ok).toBe(true);
    expect(itemsOf(A, id).map((i) => [i.text, i.off])).toEqual([['Borrowing base is defined', false], ['Insurance is in place', false]]);
    expect((await A.store.dispatch(Undo, { opId: (e as any).value.opId })).ok).toBe(true);
    expect(A.store.get().deals[id].product).toBe('');
    expect(itemsOf(A, id).map((i) => [i.text, i.off])).toEqual([['Borrowing base is defined', true], ['Insurance is in place', false]]);
  });

  it('a new deal with a structure and technology picked on the New deal form starts with their lists too', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    await bringIn(A.store, list('broad', '', ['Insurance is in place']));
    await bringIn(A.store, list('product', 'Tax equity', ['Flip date modeled']));
    await bringIn(A.store, list('technology', 'Solar', ['Module warranty in place', 'Insurance is in place']));
    await bringIn(A.store, list('technology', 'Wind', ['Turbine supply agreement executed']));
    const id = await deal(A, 'Coho', { product: 'Tax equity', technology: 'Solar' }); await settle();
    expect([A.store.get().deals[id].product, A.store.get().deals[id].technology]).toEqual(['Tax equity', 'Solar']);
    expect(itemsOf(A, id).map((i) => i.text)).toEqual(['Flip date modeled', 'Insurance is in place', 'Module warranty in place']);
  });

  it('picking another technology swaps lists: the old one’s own items go off, picking it again brings them back, Undo takes it all back', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    await bringIn(A.store, list('broad', '', ['Permits cover the whole site']));
    await bringIn(A.store, list('technology', 'LNG', ['LNG supply agreement executed', 'Permits cover the whole site']));
    await bringIn(A.store, list('technology', 'CCGT', ['Air permit issued']));
    const id = await deal(A, 'Coho', { technology: 'LNG' }); await settle();
    const on = () => itemsOf(A, id).filter((i) => !i.off).map((i) => i.text);
    const e = await A.store.dispatch(EditDeal, { dealId: id, technology: 'CCGT', swap: true }); expect(e.ok).toBe(true);
    expect(on()).toEqual(['Air permit issued', 'Permits cover the whole site']);
    expect(A.store.get().ui.toasts.map((t) => t.text).join(' | ')).toMatch(/Technology set to CCGT · 1 item off · 1 added/);
    const back = await A.store.dispatch(EditDeal, { dealId: id, technology: 'LNG', swap: true }); expect(back.ok).toBe(true);
    expect(on()).toEqual(['LNG supply agreement executed', 'Permits cover the whole site']);
    expect((await A.store.dispatch(Undo, { opId: (back as any).value.opId })).ok).toBe(true);
    expect([A.store.get().deals[id].technology, on()]).toEqual(['CCGT', ['Air permit issued', 'Permits cover the whole site']]);
  });

  it('a swap has a showing Checklist listed and counted again at once, with no check run', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    await bringIn(A.store, list('technology', 'LNG', ['LNG supply agreement executed']));
    await bringIn(A.store, list('technology', 'CCGT', ['Air permit issued']));
    const id = await deal(A, 'Coho', { technology: 'LNG' }); await settle();
    // the backend lists the deal's items that are on (tests/backend/checklist.test.ts); here, that the window asks it again
    const ai = (A.store as any).services.ai; const asked: string[] = [];
    for (const k of ['checklist', 'progress', 'checkAll', 'firstPass'] as const) { const was = ai[k]; if (was) ai[k] = (d: string, ...rest: unknown[]) => { asked.push(`${k} ${d}`); return was(d, ...rest); }; }
    await A.store.refreshChecklist(id); asked.length = 0;                                   // the Checklist page has asked for it
    expect((await A.store.dispatch(EditDeal, { dealId: id, technology: 'CCGT', swap: true })).ok).toBe(true); await settle();
    expect(asked.sort()).toEqual([`checklist ${id}`, `progress ${id}`]);
  });

  it('a swap leaves off an item a person turned off that the deal’s lists already held', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    await bringIn(A.store, list('broad', '', ['Insurance is in place']));
    await bringIn(A.store, list('technology', 'LNG', ['LNG supply agreement executed']));
    await bringIn(A.store, list('technology', 'CCGT', ['Air permit issued', 'Insurance is in place']));
    const id = await deal(A, 'Coho', { technology: 'LNG' }); await settle();
    expect((await A.store.dispatch(SetItemsOff, { dealId: id, off: [itemId(id, 'Insurance is in place')] })).ok).toBe(true);
    expect((await A.store.dispatch(EditDeal, { dealId: id, technology: 'CCGT', swap: true })).ok).toBe(true);
    expect(itemsOf(A, id).map((i) => [i.text, i.off])).toEqual([['Air permit issued', false], ['Insurance is in place', true], ['LNG supply agreement executed', true]]);
  });

  it('an item a person turned off stays off through a swap there and back; Undo keeps a swap’s items coming back', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    await bringIn(A.store, list('technology', 'LNG', ['LNG supply agreement executed', 'Regas terminal access agreed']));
    await bringIn(A.store, list('technology', 'CCGT', ['Air permit issued']));
    const id = await deal(A, 'Coho', { technology: 'LNG' }); await settle();
    const on = () => itemsOf(A, id).filter((i) => !i.off).map((i) => i.text);
    expect((await A.store.dispatch(SetItemsOff, { dealId: id, off: [itemId(id, 'Regas terminal access agreed')] })).ok).toBe(true);
    expect((await A.store.dispatch(EditDeal, { dealId: id, technology: 'CCGT', swap: true })).ok).toBe(true);
    const back = await A.store.dispatch(EditDeal, { dealId: id, technology: 'LNG', swap: true }); expect(back.ok).toBe(true);
    expect(on()).toEqual(['LNG supply agreement executed']);                                // the person's off stands
    // Undo of the swap back turns CCGT's item on again and LNG's off as a swap's; picking LNG again brings it back
    expect((await A.store.dispatch(Undo, { opId: (back as any).value.opId })).ok).toBe(true);
    expect(on()).toEqual(['Air permit issued']);
    expect((await A.store.dispatch(EditDeal, { dealId: id, technology: 'LNG', swap: true })).ok).toBe(true);
    expect(on()).toEqual(['LNG supply agreement executed']);
  });

  it('Undo of turning on an item a swap turned off leaves it a swap’s, so swapping back turns it on', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    await bringIn(A.store, list('technology', 'LNG', ['LNG supply agreement executed']));
    await bringIn(A.store, list('technology', 'CCGT', ['Air permit issued']));
    const id = await deal(A, 'Coho', { technology: 'LNG' }); await settle();
    const lng = itemId(id, 'LNG supply agreement executed'); const on = () => itemsOf(A, id).filter((i) => !i.off).map((i) => i.text);
    expect((await A.store.dispatch(EditDeal, { dealId: id, technology: 'CCGT', swap: true })).ok).toBe(true);
    const turned = await A.store.dispatch(SetItemsOff, { dealId: id, on: [lng] }); expect(turned.ok).toBe(true);
    expect((await A.store.dispatch(Undo, { opId: (turned as any).value.opId })).ok).toBe(true);
    expect(A.store.get().items[lng]).toMatchObject({ off: true, offBySwap: true });
    expect((await A.store.dispatch(EditDeal, { dealId: id, technology: 'LNG', swap: true })).ok).toBe(true);
    expect(on()).toEqual(['LNG supply agreement executed']);
  });

  it('a turned-off item stays off when the list is brought in again, and the lists keep their order', async () => {
    const A = pc('PC A', 'adoe'); await A.store.boot();
    const id = await deal(A, 'Proseware');
    await bringIn(A.store, list('broad', '', ['Insurance is in place']));
    await bringIn(A.store, list('sector', 'Solar', ['Module warranties']));
    const iid = itemId(id, 'Insurance is in place');
    expect((await A.store.dispatch(SetItemsOff, { dealId: id, off: [iid] })).ok).toBe(true);
    const r = await bringIn(A.store, list('broad', '', ['Insurance is in place', 'Hedging is in place']));
    expect(r.ok && r.value.items).toBe(1);
    expect(A.store.get().items[iid].off).toBe(true);
    expect(firmOf(A.store.get().firmList).lists.map((l) => l.layer)).toEqual(['broad', 'sector']);
  });

  it('the same wording added on two PCs is one item, with no clash', async () => {
    const A = pc('PC A', 'adoe'), B = pc('PC B', 'sroe');
    await A.store.boot(); const id = await deal(A, 'Proseware');
    await syncAll(A, B); await B.store.boot(); await B.store.loadDeal(id, { gaps: false });
    expect((await A.store.dispatch(AddDealItems, { dealId: id, items: [{ text: 'Insurance is in place', from: [{ layer: 'deal', value: '' }] }] })).ok).toBe(true);
    expect((await B.store.dispatch(AddDealItems, { dealId: id, items: [{ text: 'INSURANCE is in place.', from: [{ layer: 'broad', value: '' }] }] })).ok).toBe(true);
    await syncAll(A, B);
    const iid = itemId(id, 'insurance is in place');
    expect(A.store.get().conflicts[iid]).toBeUndefined(); expect(B.store.get().conflicts[iid]).toBeUndefined();
    expect(itemsOf(A, id).length).toBe(1); expect(itemsOf(B, id).length).toBe(1);
  });

  it('a change of bookkeeping alone never stands beside a person turning the item off', async () => {
    const A = pc('PC A', 'adoe'), B = pc('PC B', 'sroe');
    await A.store.boot(); const id = await deal(A, 'Proseware');
    expect((await A.store.dispatch(AddDealItems, { dealId: id, items: [{ text: 'Insurance is in place', from: [{ layer: 'deal', value: '' }] }] })).ok).toBe(true);
    await syncAll(A, B); await B.store.boot(); await B.store.loadDeal(id, { gaps: false });
    const iid = itemId(id, 'Insurance is in place');
    expect((await A.store.dispatch(SetItemsOff, { dealId: id, off: [iid] })).ok).toBe(true);
    const b = B.store.get().items[iid];
    expect((await B.repo.transaction({ writes: [{ kind: 'item', id: iid, data: { ...b, from: [{ layer: 'broad', value: '' }], section: 'Insurance' }, expectedRev: b.rev }] })).ok).toBe(true);
    await syncAll(A, B);
    for (const p of [A, B]) { await p.store.retryDeal(id); expect(p.store.get().conflicts[iid]).toBeUndefined(); expect(p.store.get().items[iid].off).toBe(true); }
  });

  it('turned off on one PC and off then on again on another is two versions: named, blocked, and settled by a choice', async () => {
    const A = pc('PC A', 'adoe'), B = pc('PC B', 'sroe');
    await A.store.boot(); const id = await deal(A, 'Proseware');
    expect((await A.store.dispatch(AddDealItems, { dealId: id, items: [{ text: 'Insurance is in place', from: [{ layer: 'deal', value: '' }] }] })).ok).toBe(true);
    await syncAll(A, B); await B.store.boot(); await B.store.loadDeal(id, { gaps: false });
    const iid = itemId(id, 'Insurance is in place');
    expect((await A.store.dispatch(SetItemsOff, { dealId: id, off: [iid] })).ok).toBe(true);
    expect((await B.store.dispatch(SetItemsOff, { dealId: id, off: [iid] })).ok).toBe(true);
    expect((await B.store.dispatch(SetItemsOff, { dealId: id, on: [iid] })).ok).toBe(true);
    await syncAll(A, B); await A.store.retryDeal(id);
    const c = A.store.get().conflicts[iid]; expect(c?.versions.length).toBe(2);
    expect(conflictLabel(A.store.get(), c)).toBe('The checklist item “Insurance is in place”');
    const blocked = await A.store.dispatch(SetItemsOff, { dealId: id, ...(A.store.get().items[iid].off ? { on: [iid] } : { off: [iid] }) });
    expect(!blocked.ok && blocked.error.message).toMatch(/Two versions\. Choose one first|two versions/i);
    const on = c.versions.find((v) => (v.data as any)?.off === false)!;
    expect((await A.store.dispatch(ResolveConflict, { dealId: id, recordId: iid, keep: on.id })).ok).toBe(true);
    expect(A.store.get().conflicts[iid]).toBeUndefined(); expect(A.store.get().items[iid].off).toBe(false);
  });
});
