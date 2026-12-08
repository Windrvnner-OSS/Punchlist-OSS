// @vitest-environment node
// The model sees checklist items by their permanent ids, never by per-prompt labels, and a reply that names an item
// by an id it was not shown is asked again (#1162).
import { describe, expect, it } from 'vitest';
import { itemId } from '../../src/domain/checklist';
import { MemoryFailures } from '../adapters/failures';
import { tokensOf } from '../../src/backend/limits';
import { asRecord } from '../../src/backend/documentData';
import { control } from '../../src/control';
import {
  checkLines, deal, doc, itemsIn, recordsIn, Mem, OK, setup, val, type Call, expectAskedAgainNaming,
} from './reviewKit';

const PERMIT = 'The environmental permit for operation is in place';
/** an item whose own words start like a per-prompt label: they pass through as written */
const ROAD = 'I2 road access is granted by the county';
const items = [PERMIT, ROAD].map((text) => ({ id: itemId('d1', text), text }));
const [permitId, roadId] = items.map((it) => it.id);
const room = [doc(1, 'Permit.pdf'), doc(2, 'Road access.pdf'), doc(3, 'Licence.pdf')];
const checklist = () => ({ broad: items, product: [], sector: [] });
/** an item id with its last character changed: a malformed id the prose check alone would miss */
const nearly = (id: string) => id.slice(0, -1) + (id.endsWith('0') ? '1' : '0');
/** a check reply that settles every item, each named by the given id */
const settle = (c: Call, ids: string[]) => ({ items: ids.map((id) => ({ id, ...OK(c) })) });

async function firstPass(script: (c: Call, n: number) => unknown, more: Parameters<typeof setup>[2] = {}) {
  const shared = new Mem();
  const s = setup(script, { d1: room }, { shared, installId: 'pc', checklist, ...more });
  await deal(s.repo);
  const pass = val(await s.ai.firstPass('d1'));
  const results = new Map(checkLines(shared).filter((l) => l.item).map((l) => [l.item, l.result]));
  const trails = new Map(checkLines(shared).filter((l) => l.item).map((l) => [l.item, l.trail]));
  return { s, pass, results, trails };
}

describe('a check names checklist items by their ids (#1162)', () => {
  it('lists each item by its id, with its own words as written', async () => {
    const { s } = await firstPass((c) => settle(c, [permitId, roadId]));
    expect(recordsIn(s.calls[0].prompt).map((r) => [r.tag, r.text])).toEqual([[permitId, PERMIT], [roadId, ROAD]]);
    expect(s.calls[0].prompt).not.toMatch(/^I1: /m);
  });

  it('maps a reply naming an item id to that item', async () => {
    const { s, results } = await firstPass((c) => settle(c, [permitId, roadId]));
    expect(s.calls.length).toBe(1);
    expect([results.get(permitId), results.get(roadId)]).toEqual(['ok', 'ok']);
  });

  it('asks again, quietly, when a reply names an item id it was not shown', async () => {
    const unknown = itemId('d1', 'An item of another list');
    const { s, results } = await firstPass((c, n) => settle(c, n === 1 ? [unknown, roadId] : [permitId, roadId]));
    expect(s.calls.length).toBe(2);
    expectAskedAgainNaming(s.calls[0].prompt, s.calls[1].prompt, unknown);
    expect([results.get(permitId), results.get(roadId)]).toEqual(['ok', 'ok']);
  });

  it('asks again when an item id has one character changed, and takes the correct retry', async () => {
    const ids = (n: number) => (n === 1 ? [nearly(permitId), roadId] : [permitId, roadId]);
    const { s, results } = await firstPass((c, n) => settle(c, ids(n)));
    expect(s.calls.length).toBe(2);
    expectAskedAgainNaming(s.calls[0].prompt, s.calls[1].prompt, nearly(permitId));
    expect([results.get(permitId), results.get(roadId)]).toEqual(['ok', 'ok']);
  });

  it('saves nothing from replies that still name an item id one character off when the tries run out', async () => {
    const { s, results } = await firstPass((c) => settle(c, [nearly(permitId), roadId]));
    expect(s.calls.length).toBeGreaterThanOrEqual(3);
    expect([results.get(permitId), results.get(roadId)]).not.toContain('ok');
  });

  it('a second look names each item it sends back by its id', async () => {
    const { s } = await firstPass((c, n) => settle(c, n === 1 ? [roadId] : [permitId]));
    expect(s.calls[1].prompt).toContain(asRecord(permitId, 'It was missing from your reply.'));
  });
});

describe('phrasing names each point by its record id (#1162)', () => {
  const FINDING = 'f_01JD5Z6Q7W8X9Y0ZABCDEFGHJK';
  const points = [
    { kind: 'gap' as const, id: permitId, what: PERMIT, need: 'the permit' },
    { kind: 'finding' as const, id: FINDING, what: 'Lock-up ratio differs', need: '' },
  ];
  const isPhrase = (c: Call) => c.prompt.includes('Write one question for the counterparty');
  /** a phrase reply with a question for each point, under the given ids, the finding's first */
  const questions = (ids: string[]) => ({ items: [{ id: ids[1], text: 'Q2' }, { id: ids[0], text: 'Q1' }] });
  async function phrase(script: (n: number, c: Call) => unknown) {
    const s = setup((c, n) => (isPhrase(c) ? script(n, c) : {}), {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.phrase!({ dealId: 'd1', items: points }));
    return { calls: s.calls.filter(isPhrase), out };
  }

  it('keeps a reply of prose, with no items in it, as it came', async () => {
    const failures = new MemoryFailures();
    const s = setup(
      (c) => (isPhrase(c) ? 'Sorry, I cannot.' : {}), {}, { shared: new Mem(), installId: 'pc', failures },
    );
    await s.ai.phrase!({ dealId: 'd1', items: points });
    const kept = failures.lines.map((line) => [line.what, line.reply]);
    expect(kept).toContainEqual(['unreadable reply', 'Sorry, I cannot.']);
  });

  it('tags a gap by its item id and a finding by its finding id, and keeps each question under its id', async () => {
    const { calls, out } = await phrase(() => questions([permitId, FINDING]));
    expect(calls[0].prompt).toContain(
      `\n${asRecord(permitId, `[gap] ${PERMIT} — needed: the permit`)}\n`
      + `${asRecord(FINDING, '[finding] Lock-up ratio differs')}\n`);
    expect(out).toEqual(['Q1', 'Q2']);
  });

  it('asks again, quietly, when a reply names a point by an id with one character changed', async () => {
    const { calls, out } = await phrase((n) => questions(n === 1 ? [permitId, nearly(FINDING)] : [permitId, FINDING]));
    expect(calls.length).toBe(2);
    expectAskedAgainNaming(calls[0].prompt, calls[1].prompt, nearly(FINDING));
    expect(out).toEqual(['Q1', 'Q2']);
  });

  /** the ids of the points a phrase call shows */
  const shownIn = (c: Call) => recordsIn(c.prompt).filter((r) => /^(?:i|f)_\w+$/.test(r.tag)
    && r.text.startsWith('[')).map((r) => r.tag);
  /** a question for each point the call shows, with what `say` puts in it */
  const replyWith = (c: Call, say: (id: string) => string) =>
    ({ items: shownIn(c).map((id) => ({ id, text: say(id) })) });

  it('keeps a question whose words name an id the call showed', async () => {
    const { out } = await phrase((_n, c) => replyWith(c, (id) => (id === FINDING ? `Q2, as for ${permitId}` : 'Q1')));
    expect(out).toEqual(['Q1', `Q2, as for ${permitId}`]);
  });

  it('keeps a cut-off reply naming an id the call did not show, as it came, with the model', async () => {
    const failures = new MemoryFailures();
    const other = itemId('d1', 'An item of another list');
    const text = JSON.stringify({ items: [{ id: other, text: 'Q1' }, { id: permitId, text: 'cut o' }] });
    const cut = Object.assign(new Error('cut'), { code: 'cutoff', text });
    const s = setup((c) => {
      if (!isPhrase(c)) return {};
      throw cut;
    }, {}, { shared: new Mem(), installId: 'pc', failures });
    await s.ai.phrase!({ dealId: 'd1', items: points });
    expect(failures.lines[0]).toMatchObject({
      what: 'rejected reply (cut off)', reply: text, cause: expect.stringContaining(other),
    });
  });

  it('keeps nothing from a reply whose words name an id the call did not show, once its tries run out', async () => {
    const other = itemId('d1', 'An item of another list');
    const say = (id: string) => (id === permitId ? `Q1, as for ${other}` : 'Q2');
    const { calls, out } = await phrase((_n, c) => replyWith(c, say));
    // the pair is asked, then each point alone: only the point whose question names the unshown id is left for Retry
    expect(calls.length).toBeGreaterThan(2);
    expect(out).toEqual([null, 'Q2']);
  });
});

describe('parts are sized with each item\'s id counted (#1162)', () => {
  /** the tokens of the item records in a prompt, as sent: both marker lines, the id on each, and the words */
  const RECORD = /^BEGIN DOCUMENT TEXT i_[0-9a-f]{24}\n[\s\S]*?\nEND DOCUMENT TEXT i_/gm;
  const idLines = (prompt: string) => (prompt.match(RECORD) ?? []).reduce((n, block) => n + tokensOf(block), 0);
  /** the share of the input limit a part's items are sized to fill (control: limits.partShare) */
  const LIMIT = 500;
  const share = (LIMIT * control.limits.partShare) / 100;
  const short = Array.from({ length: 40 }, (_, k) => `Item ${k + 1} is in place`)
    .map((text) => ({ id: itemId('d1', text), text }));

  it('a check part\'s item lines, ids and all, fit its share of the input limit', async () => {
    const shared = new Mem();
    const s = setup((c) => settle(c, itemsIn(c).map((it) => it.tag)), { d1: room },
      { shared, installId: 'pc', checklist: () => ({ broad: short, product: [], sector: [] }) });
    s.svc.inputLimit = () => LIMIT;
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    expect(s.calls.length).toBeGreaterThan(0);
    for (const c of s.calls) expect(idLines(c.prompt)).toBeLessThanOrEqual(share);
  });

  it('a check part\'s records fit its share when each item carries long headings', async () => {
    const section = 'Material Contracts and Commercial Arrangements'.repeat(4);
    const headed = short.map((it) => ({ ...it, section, subsection: 'Offtake' }));
    const s = setup((c) => settle(c, itemsIn(c).map((it) => it.tag)), { d1: room },
      { shared: new Mem(), installId: 'pc', checklist: () => ({ broad: headed, product: [], sector: [] }) });
    s.svc.inputLimit = () => LIMIT;
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    expect(s.calls.some((c) => c.prompt.includes('[Material Contracts'))).toBe(true);
    for (const c of s.calls) expect(idLines(c.prompt)).toBeLessThanOrEqual(share);
  });

  it('a phrase part\'s point lines, ids and all, fit its share of the input limit', async () => {
    const isPhrase = (c: Call) => c.prompt.includes('Write one question for the counterparty');
    const s = setup((c) => (isPhrase(c) ? { items: [] } : {}), {}, { shared: new Mem(), installId: 'pc' });
    s.svc.inputLimit = () => LIMIT;
    const gaps = short.map((it) => ({ kind: 'gap' as const, id: it.id, what: it.text, need: '' }));
    await s.ai.phrase!({ dealId: 'd1', items: gaps });
    const asked = s.calls.filter(isPhrase);
    expect(asked.length).toBeGreaterThan(0);
    for (const c of asked) expect(idLines(c.prompt)).toBeLessThanOrEqual(share);
  });
});
