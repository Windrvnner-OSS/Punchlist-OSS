// @vitest-environment node
// A sampled pass the standard model gave no usable reply on is not confirmed (#1553): it keeps its recorded result,
// and the sample line says it was not answered, so the tally never counts it as confirmed.
import { describe, it, expect } from 'vitest';
import { tooLong, cutOff } from '../../src/backend/limits';
import { setup, doc, val, deal, Mem, checkLines, itemsIn, OK, type Call } from './reviewKit';

const room = () => ({
  d1: [
    doc(1, 'Credit Agreement.pdf', { words: ['facility', 'agreement'] }),
    doc(2, 'Term sheet.pdf', { words: ['term'] }),
  ],
});
const items = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: `c${i + 1}`,
  text: `Checklist point ${i + 1} about the credit agreement`,
}));
/** a checklist of n broad items */
const listOf = (n: number) => () => ({ broad: items(n), product: [], sector: [] });

describe('a sampled pass the standard model could not answer on', () => {
  it('a first pass: no sampled item counts as confirmed, and the sample says so', async () => {
    const shared = new Mem();
    const refusal = 'I am sorry, I cannot help with that.';
    const s = setup(() => refusal, room(), { shared, installId: 'pc', checklist: listOf(25) });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    const lines = checkLines(shared);
    const sampled = lines.filter((l) => l.sample);
    expect(sampled.length).toBe(5);
    // an item the standard model gave no usable reply on is not settled, so it cannot count as confirmed
    expect(sampled.filter((l) => l.sample!.after === 'ok')).toEqual([]);
  });

  it('a quick check: none of the sample counts as confirmed', async () => {
    const shared = new Mem(); let broken = false;
    const ok = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
    const refusal = 'I am sorry, I cannot help with that.';
    const reply = (c: Call) => (broken && c.model !== 'fast' ? refusal : ok(c));
    const s = setup(reply, room(), { shared, installId: 'pc', checklist: listOf(25) });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    broken = true;
    const r = val(await s.ai.checkAll({ dealId: 'd1' }));
    expect(r.sample).toEqual({ size: 0, overturned: 0 });
  });

  it('a quick check whose sample is refused as too long, even alone, does not count it as confirmed', async () => {
    let refuse = false;
    const ok = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
    const reply = (c: Call) => {
      if (refuse && c.model !== 'fast') throw tooLong('too long', 413);
      return ok(c);
    };
    const s = setup(reply, room(), { shared: new Mem(), installId: 'pc', checklist: listOf(25) });
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    refuse = true;
    const r = val(await s.ai.checkAll({ dealId: 'd1' }));
    expect(r.sample).toEqual({ size: 0, overturned: 0 });
  });

  it('a first pass whose sample replies are all cut off does not count the sample as confirmed', async () => {
    const shared = new Mem();
    const reply = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
    const s = setup(reply, room(), { shared, installId: 'pc', checklist: listOf(25) });
    const orig = s.svc.complete.bind(s.svc);
    s.svc.complete = async (input) => {
      const r = await orig(input);
      if (input.model === 'fast' || r.length <= 50) return r;
      throw cutOff('cut off', r.slice(0, 50));
    };
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    const sampled = checkLines(shared).filter((l) => l.sample);
    expect(sampled.length).toBe(5);
    expect(sampled.filter((l) => l.sample!.after === 'ok')).toEqual([]);
  });
});
