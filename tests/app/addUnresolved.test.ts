// @vitest-environment node
import { expect, it } from 'vitest';
import {
  prepareUnresolved, submitUnresolved, retryUnresolved,
  selectUnresolved, type UnresolvedPreview,
} from '../../src/app/addUnresolved';
import { RetryUnresolved } from '../../src/app/actions/unresolved';
import { CreateQuestion } from '../../src/app/commands/questions';
import { linkApproval } from '../../src/app/unresolvedLinks';
import { itemId } from '../../src/domain/checklist';
import { ok } from '../../src/domain/result';
import type { ChecklistRow } from '../../src/ports';
import { setup, recordsIn, type Call, val } from '../backend/reviewKit';
import { ITEMS } from '../fixtures/pastedList';
import { deal, make } from './importKit';


/** each point of a phrase call, by its record id (#1162), and its words */
const points = (prompt: string) => recordsIn(prompt).flatMap((r) => {
  const what = /^\[(?:gap|finding)\] (.+)$/.exec(r.text)?.[1];
  return what !== undefined && /^(?:i|f)_[0-9A-Za-z]+$/.test(r.tag) ? [{ id: r.tag, what }] : [];
});
const questionFor = (what: string) => `Please provide the evidence for this checklist point: ${what}`;
const reply = (call: Call) => points(call.prompt).map(({ id, what }) => ({ id, text: questionFor(what) }));

async function fixture(answer: (call: Call) => { items: ReturnType<typeof reply> }) {
  const { store } = make();
  const dealId = await deal(store);
  const rows = ITEMS.map(({ t }): ChecklistRow => ({ id: itemId(dealId, t), text: t, result: 'gap', docs: [] }));
  const model = setup(answer, {});
  store.services.ai.checklist = async () => ok(rows);
  store.services.ai.phrase = model.ai.phrase!.bind(model.ai);
  expect(rows.length).toBeGreaterThan(100);
  return { store, dealId, rows, model };
}

async function previewOf({ store, dealId }: Awaited<ReturnType<typeof fixture>>) {
  const counts: number[] = [];
  const preview = val(await prepareUnresolved(store, dealId, { count: (count) => counts.push(count) }));
  return { preview, counts };
}

async function apply(
  { store, dealId }: Awaited<ReturnType<typeof fixture>>,
  { points, links }: Pick<UnresolvedPreview, 'points' | 'links'>,
) {
  return submitUnresolved(store, dealId, { points, links });
}

it('quietly retries a transient model failure and adds every question to its checklist item', async () => {
  const calls: string[][] = [];
  const env = await fixture((call) => {
    const items = reply(call);
    calls.push(items.map((item) => item.text));
    if (calls.length === 1) throw new Error('The model did not answer this time');
    return { items };
  });
  const { store, rows } = env;
  const { preview, counts } = await previewOf(env);
  expect(counts).toEqual(Array.from({ length: rows.length + 1 }, (_, index) => rows.length - index));
  expect(calls[1]).toEqual(calls[0]);
  expect(preview.out).toEqual([]);
  expect(preview.points.map(({ itemId, text }) => [itemId, text])).toEqual(
    rows.map((row) => [row.id, questionFor(row.text)]),
  );
  expect(Object.values(store.get().questions)).toEqual([]);
  const applied = await apply(env, preview);
  expect(applied).toMatchObject({ kind: 'added', opId: expect.any(String) });
  if (applied.kind !== 'added') throw new Error('Unresolved questions were not added');
  expect(applied.results.map((row) => [row.result, 'linkedItem' in row && row.linkedItem])).toEqual(
    rows.map(({ id }) => ['created', id]),
  );
  expect(Object.values(store.get().questions).map((q) => [q.linkedItem?.id, q.text])).toEqual(
    rows.map((row) => [row.id, questionFor(row.text)]),
  );
});

it('retries only the missing question and keeps the selected link, unchecked point, and drafted words', async () => {
  const missing = questionFor(ITEMS[4].t);
  const requested: string[][] = [];
  let available = false;
  const env = await fixture((call) => {
    const items = reply(call);
    requested.push(items.map((item) => item.text));
    return { items: items.filter((item) => available || item.text !== missing) };
  });
  const { store, dealId, rows } = env;
  const existingText = `Can you confirm the following: ${rows[1].text}?`;
  val(await store.dispatch(CreateQuestion, { dealId, text: existingText }));
  const existing = Object.values(store.get().questions)[0];
  store.services.ai.askedAlready = async ({ point }) => ok(point === rows[1].text ? existing.id : null);
  const { preview } = await previewOf(env);
  expect(preview.out.map((p) => p.itemId)).toEqual([rows[4].id]);
  expect(requested.filter((texts) => texts.includes(missing)).length).toBeGreaterThan(1);
  expect(preview.links.map(({ point, q }) => [point.itemId, q.id])).toEqual([[rows[1].id, existing.id]]);
  const off = new Set([preview.points.find(({ itemId }) => itemId === rows[2].id)!.key]);
  const selection = preview.links[0];
  const linked = new Map([[selection.point.key, linkApproval(selection)]]);
  const old = selectUnresolved(preview, off, linked);
  const retry = () => RetryUnresolved.run(store, {
    dealId, points: preview.points.map(({ key, text }) => ({ key, text })), keys: preview.out.map(({ key }) => key),
  });
  const refused = await retry();
  expect(refused.ok === false && refused.error.message).toContain('left a point without a question');
  expect(selectUnresolved(preview, off, linked)).toEqual(old);
  available = true;
  const retried = val(await retry());
  const ready = { ...preview, points: retried.points, out: retried.out };
  expect(requested.at(-1)).toEqual([missing]);
  expect(ready.out).toEqual([]);
  expect(ready.points.find(({ key }) => key === preview.out[0].key)?.text).toBe(missing);
  const selected = selectUnresolved(ready, off, linked);
  expect(selected.links).toEqual(old.links);
  expect(selected.points.filter((p) => p.text !== missing)).toEqual(old.points);
  const applied = await apply(env, selected);
  expect(applied).toMatchObject({ kind: 'added', opId: expect.any(String) });
  if (applied.kind !== 'added') throw new Error('The selected questions were not applied');
  expect(applied.results).toHaveLength(selected.points.length + selected.links.length);
  expect(applied.results.at(-1)).toMatchObject({
    result: 'linked', questionId: existing.id, linkedItem: rows[1].id,
  });
  const questions = Object.values(store.get().questions);
  expect(questions).toHaveLength(rows.length - 1);
  expect(questions.find((q) => q.id === existing.id)).toMatchObject({
    text: existingText, linkedItem: { id: rows[1].id },
  });
  expect(questions.some((q) => q.linkedItem?.id === rows[2].id)).toBe(false);
});

function retryInput(dealId: string, preview: UnresolvedPreview) {
  return {
    dealId,
    points: preview.points.map(({ key, text }) => ({ key, text })),
    keys: preview.out.map(({ key }) => key),
  };
}

it('retries the unphrased points after a phrased one settled, and omits the settled point', async () => {
  const missing = questionFor(ITEMS[4].t);
  let available = false;
  const env = await fixture((call) => {
    const items = reply(call);
    return { items: items.filter((item) => available || item.text !== missing) };
  });
  const { store, dealId, rows } = env;
  const { preview } = await previewOf(env);
  rows[0] = { ...rows[0], result: 'satisfied' };
  await store.refreshChecklist(dealId);
  available = true;
  const answer = val(await RetryUnresolved.run(store, retryInput(dealId, preview)));
  expect(answer.out).toEqual([]);
  expect(answer.points.map(({ key }) => key)).not.toContain(`i:${rows[0].id}`);
  expect(answer.points.some(({ text }) => text === missing)).toBe(true);
});

it('reads the checklist before it checks the points to retry, so a saved preview still retries', async () => {
  const missing = questionFor(ITEMS[4].t);
  let available = false;
  const env = await fixture((call) => {
    const items = reply(call);
    return { items: items.filter((item) => available || item.text !== missing) };
  });
  const { store, dealId } = env;
  const { preview } = await previewOf(env);
  (store as any).set({ ...store.get(), checklists: {} });
  available = true;
  const answer = val(await RetryUnresolved.run(store, retryInput(dealId, preview)));
  expect(answer.out).toEqual([]);
});

it('refuses a retry for a point that is no longer unresolved, and changes nothing', async () => {
  const env = await fixture((call) => ({ items: reply(call) }));
  const { store, dealId } = env;
  const before = structuredClone(store.get().questions);
  const refused = await RetryUnresolved.run(store, { dealId, points: [], keys: ['i:gone'] });
  expect(refused).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  expect(store.get().questions).toEqual(before);
});

it('writes nothing if a selected gap settles after the preview', async () => {
  const env = await fixture((call) => ({ items: reply(call) }));
  const { store, rows } = env;
  const { preview } = await previewOf(env);
  const settled = rows[0];
  rows[0] = { ...settled, result: 'satisfied' };
  const result = await apply(env, preview);
  expect(result).toMatchObject({ kind: 'changed', count: 1 });
  if (result.kind !== 'changed') throw new Error('Expected the stale preview to be refused');
  expect(Object.values(store.get().questions)).toEqual([]);
  expect(result.keys.has(`i:${settled.id}`)).toBe(false);
});

it('says why a rejected phrase call failed, with its own text', async () => {
  const env = await fixture((call) => ({ items: reply(call) }));
  const { store, dealId } = env;
  const { preview } = await previewOf(env);
  store.services.ai.phrase = async () => { throw new Error('model gone'); };
  const unphrased = preview.points.slice(0, 1).map((point) => ({ ...point, what: 'A point never phrased' }));
  const retried = await retryUnresolved(store, dealId, unphrased as never);
  expect(retried.ok ? '' : retried.error.message).toBe('model gone');
});
