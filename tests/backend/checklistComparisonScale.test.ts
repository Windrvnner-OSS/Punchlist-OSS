// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { setup, val, Mem, type Call } from './reviewKit';
import { dealList } from './dealList';
import { tooLong } from '../../src/backend/limits';
import { range, lines, asking, isSame, mineIn } from './checklistImportAiKit';

// the stand-in model pairs the list's repeats whenever both are in the call, as a model that reads well would
const judgeOf = (all: string[], twins: [number, number][]) => (c: { prompt: string }) => {
  const at = new Map(all.map((t, k) => [t, k]));
  const shown = lines(c).map((t) => at.get(t)!);
  const pos = new Map(shown.map((g, k) => [g, k + 1]));
  const m = asking(c);
  const pairs = [];
  for (const [a, b] of twins) {
    const x = pos.get(a);
    const y = pos.get(b);
    if (x && y && (x <= m || y <= m)) pairs.push(x <= m ? { a: x, b: y, why: 'same' } : { a: y, b: x, why: 'same' });
  }
  return { pairs };
};

describe('the duplicate check on a list of deal size', () => {
  const { items: list, repeats } = dealList();
  const judge = judgeOf(list, repeats);
  const sorted = (ps: number[][]) => ps.sort((x, y) => x[0] - y[0] || x[1] - y[1]);

  it('asks about 2,400 items and the general list in one call, and finds every repeat', async () => {
    expect(new Set(list).size).toBe(list.length);
    const s = setup((c) => (isSame(c) ? judge(c) : {}), {}, { shared: new Mem(), installId: 'pc' });
    const general = ['Insurance certificates were delivered to lenders', 'The site survey is certified'];
    const out = val(await s.ai.sameMeaning!({ items: list, against: general }));
    const asked = s.calls.filter(isSame);
    expect(asked.length).toBe(1);
    expect(mineIn(asked[0])).toEqual(list);
    expect(lines(asked[0]).slice(asking(asked[0]))).toEqual(general);
    expect(out.pairs.map((p) => [p.a, p.b])).toEqual(sorted(repeats.map(([a, b]) => [a, b])));
    expect(out.missed).toBeUndefined();
  });

  it('maps pairs with the general list back to it', async () => {
    // the first 400 items are the general list; a repeat of one of them in the list brought in is a pair with the
    // general list
    const s = setup((c) => (isSame(c) ? judge(c) : {}), {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.sameMeaning!({ items: list.slice(400), against: list.slice(0, 400) }));
    const want = repeats.filter(([, b]) => b >= 400).map(
      ([a, b]) => (a < 400 ? [b - 400, a, 1] : [a - 400, b - 400, 0]));
    expect(out.pairs.map((p) => `${p.a}:${p.b}:${Number(p.inAgainst)}`).sort()).toEqual(
      want.map((w) => w.join(':')).sort());
    expect(want.some((w) => w[2] === 1)).toBe(true);   // the list has pairs with the general list to find
  });

  it(
    'a reply cut off at the length limit is asked for again for half the items at a time; what answered is ' +
    'kept, the rest listed as missed and asked about alone later',
    async () => {
    const items = list.slice(0, 200);
    const twins: [number, number][] = [[10, 100], [120, 170]];
    const pairsIn = judgeOf(items, twins);
    // the whole list's reply, and every reply asking about item 160, is cut off at the service's length limit
    const cut = () => { throw Object.assign(new Error('cut off'), { code: 'cutoff' }); };
    const s = setup((c) => (!isSame(c) ? {} : asking(c) === 200 || mineIn(c).includes(items[160]
      ) ? cut() : pairsIn(c)), {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.sameMeaning!({ items, against: [] }));
    // 0–99 answers, seeing 100–199; 100–149 answers; 150–174 never does; 175–199 answers
    expect(s.calls.filter(isSame).map(asking)).toEqual([200, 100, 100, 50, 50, 25, 25]);
    expect(out.pairs.map((p) => [p.a, p.b])).toEqual([[10, 100], [120, 170]]);
    expect(out.missed).toEqual({ kind: 'failed', at: range(150, 175) });
    // a reply that arrives but cannot be read is asked for again the same way
    const garbled = setup((c) => (!isSame(c) ? {} : asking(c) === 200 ? 'not JSON at all' : pairsIn(c)), {},
      { shared: new Mem(), installId: 'pc' });
    expect(val(await garbled.ai.sameMeaning!({ items, against: [] })).pairs.length).toBe(2);
    expect(garbled.calls.filter(isSame).map(asking)).toEqual([200, 100, 100]);
    // asked again about those, with repeats and places out of range left out: one call, shown every item after the
    // first of them
    const again = setup((c) => (isSame(c) ? pairsIn(c) : {}), {}, { shared: new Mem(), installId: 'pc' });
    const back = val(await again.ai.sameMeaning!(
      { items, against: [], only: [...out.missed!.at, 150, -1, 5000, 1.5] }));
    const c = again.calls.filter(isSame); expect(c.length).toBe(1);
    expect(mineIn(c[0]).map((t) => items.indexOf(t))).toEqual(range(150, 175));
    expect(lines(c[0]).slice(asking(c[0])).map((t) => items.indexOf(t))).toEqual(range(175, 200));
    expect(back.missed).toBeUndefined();
  });

  it(
    'a list too long for one call is asked about in parts, a few at a time; when the service fails one, no ' +
    'more are begun and its items are listed as missed',
    async () => {
    // 6,200 items: parts of 3,000, 3,000 and 200, each shown the items after it
    const long = [...list, ...list.map((t) => `${t} (second set)`),
      ...list.slice(0, 1400).map((t) => `${t} (third set)`)];
    const twins: [number, number][] = [[5, 4000], [3500, 6100]]; const pairsIn = judgeOf(long, twins);
    for (const error of [Object.assign(new Error('down'), { code: 'unreachable' }), new Error('refused')]) {
      const s = setup((c) => { if (!isSame(c)) return {};
        if (mineIn(c).includes(long[0])) throw error;
        return pairsIn(c); }, {}, { shared: new Mem(), installId: 'pc', retry: { retries: 0 } });
      const out = val(await s.ai.sameMeaning!({ items: long, against: [] }));
      const asked = s.calls.filter(isSame);
      expect(asked.map((c) => [asking(c), lines(c).length])).toEqual([[3000, 6200], [3000, 3200], [200, 200]]);
      // all three begun at once
      expect(out.pairs.map((p) => [p.a, p.b])).toEqual([[3500, 6100]]);
      expect(out.missed).toEqual({
        kind: error.message === 'down' ? 'unreachable' : 'failed', at: range(0, 3000),
        cause: expect.stringContaining(error.message),
      });
    }
    const none = setup((c) => { if (isSame(c)) throw Object.assign(new Error('down'), { code: 'unreachable' });
      return {}; }, {}, { shared: new Mem(), installId: 'pc' });
    const r = await none.ai.sameMeaning!({ items: list, against: [] });
    expect(r.ok).toBe(false); if (!r.ok) expect(r.error.kind).toBe('unreachable');
  });
});

describe('the duplicate check when the service refuses a call as too long (#452)', () => {
  const { items: list } = dealList();
  const refuse = () => {
    throw tooLong('too long', 400);
  };
  /** what the stand-in service takes: a call showing more characters than `most` is refused as too long */
  const refuseOver = (most: number, judge: (c: { prompt: string }) => unknown) => (c: Call) => {
    if (!isSame(c)) return {};
    return lines(c).join('\n').length > most ? refuse() : judge(c);
  };

  it('cuts both sides it shows: 7,000 items and the general list are all compared within the limit', async () => {
    const second = list.map((t) => `${t} (second set)`);
    const third = list.slice(0, 2200).map((t) => `${t} (third set)`);
    const long = [...list, ...second, ...third];
    const general = range(0, 100).map((k) => `General item ${k} is in place`);
    expect(long.length).toBe(7000);
    // within a part, across the parts, across the halves of a part, and with the general list
    const twins: [number, number][] = [[5, 4000], [3500, 6100], [10, 6990], [2990, 3010], [100, 7005], [1400, 1600]];
    const limit = 5000;
    const judge = judgeOf([...long, ...general], twins);
    const takes = (c: Call) => lines(c).length <= limit;
    const s = setup((c) => (isSame(c) && !takes(c) ? refuse() : judge(c)), {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.sameMeaning!({ items: long, against: general }));
    expect(out.pairs.map((p) => [p.a, p.b, p.inAgainst])).toEqual([
      [5, 4000, false],
      [10, 6990, false],
      [100, 5, true],
      [1400, 1600, false],
      [2990, 3010, false],
      [3500, 6100, false],
    ]);
    expect(out.missed).toBeUndefined();
    const asked = s.calls.filter(isSame);
    expect(asked.filter((c) => !takes(c)).length).toBeLessThanOrEqual(6);
    expect(asked.filter(takes).length).toBeLessThanOrEqual(30);
  });

  it('compares each pair once after a cut: 2,000 items and 300 general items, 200 lines to a call', async () => {
    const items = list.slice(0, 2000);
    const general = range(0, 300).map((k) => `General item ${k} is in place`);
    const all = [...items, ...general];
    const place = new Map(all.map((t, k) => [t, k]));
    const width = all.length;
    const compared = new Uint8Array(width * width);
    let pairs = 0;
    let answered = 0;
    const s = setup((c) => {
      if (!isSame(c)) return {};
      if (lines(c).length > 200) return refuse();
      answered++;
      const here = lines(c).map((t) => place.get(t)!);
      const mine = here.slice(0, asking(c));
      const rest = here.slice(asking(c));
      const crossing = c.prompt.includes('outside that range');
      mine.forEach((a, at) => {
        for (const b of crossing ? rest : [...mine.slice(at + 1), ...rest]) {
          const key = Math.min(a, b) * width + Math.max(a, b);
          compared[key]++;
          pairs++;
        }
      });
      return { pairs: [] };
    }, {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.sameMeaning!({ items, against: general }));
    expect(out.missed).toBeUndefined();
    expect(compared.reduce((most, count) => Math.max(most, count), 0)).toBe(1);
    expect(pairs).toBe((2000 * 1999) / 2 + 2000 * 300);
    // the same list took 727 calls when each cut call compared the items brought in with each other again
    expect(answered).toBeLessThanOrEqual(380);
  });

  it('never sends a call as heavy as one the service refused, and asks the rest at the smaller size', async () => {
    const items = list.slice(0, 200);
    const sizes: { weight: number; refused: boolean }[] = [];
    const judge = judgeOf(items, [[10, 100], [120, 170]]);
    const s = setup((c) => {
      if (!isSame(c)) return {};
      const weight = lines(c).join('\n').length;
      sizes.push({ weight, refused: weight > 600 });
      return weight > 600 ? refuse() : judge(c);
    }, {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.sameMeaning!({ items, against: [] }));
    expect(out.pairs.map((p) => [p.a, p.b])).toEqual([[10, 100], [120, 170]]);
    expect(out.missed).toBeUndefined();
    sizes.forEach(({ weight }, k) => {
      const before = sizes.slice(0, k).filter((size) => size.refused).map((size) => size.weight);
      // weight is counted in characters here, the app's estimate in tokens of them: the same order
      if (before.length) expect(weight).toBeLessThan(Math.min(...before));
    });
  });

  it('sends a pair that cannot be cut however heavy the refused ones were estimated to be', async () => {
    // four texts of one length, so the estimate cannot tell them apart; the service counts the first two as heavy
    const items = [1, 2, 3, 4].map((k) => `Item ${k} is in place`);
    const weight = new Map(items.map((t, k) => [t, [100, 100, 20, 20][k]]));
    const judge = judgeOf(items, [[0, 2], [1, 3], [2, 3]]);
    const sent: number[] = [];
    const s = setup((c) => {
      if (!isSame(c)) return {};
      const total = lines(c).reduce((sum, t) => sum + weight.get(t)!, 0);
      sent.push(total);
      return total > 150 ? refuse() : judge(c);
    }, {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.sameMeaning!({ items, against: [] }));
    expect(out.pairs.map((p) => [p.a, p.b])).toEqual([[0, 2], [1, 3], [2, 3]]);
    expect(out.missed).toEqual({ kind: 'failed', at: [0] });
    // the light pair was sent although a pair of the same length was refused
    expect(sent).toContain(40);
  });

  it('a pair too long even when shown alone leaves only its item missed, to be asked about again', async () => {
    // two items that are each too long to be shown with the other, in a list of items the service takes by the dozen
    const items = list.slice(0, 200).map((t, k) => (k === 50 || k === 150 ? `${t} ${'x'.repeat(400)}` : t));
    const judge = judgeOf(items, [[10, 100], [120, 170]]);
    const s = setup(refuseOver(600, judge), {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.sameMeaning!({ items, against: [] }));
    expect(out.pairs.map((p) => [p.a, p.b])).toEqual([[10, 100], [120, 170]]);
    expect(out.missed).toEqual({ kind: 'failed', at: [50] });
  });
});
