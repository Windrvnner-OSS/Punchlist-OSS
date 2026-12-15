// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { PROVIDER } from '../../src/control';
import { setup, val, Mem, type Call } from './reviewKit';
import { range } from './checklistImportAiKit';
import { answer, cut, ids, isPhrase, lines, points } from './checklistGapKit';

describe('question reply parsing and retry', () => {
  it(
    'a reply that stops partway with no word from the service is treated as cut off: no half-written ' +
    'question is kept',
    async () => {
    // the stand-in sends only the first 3,000 characters of a reply and says nothing of it
    const s = setup((c) => (!isPhrase(c
      ) ? {} : JSON.stringify({ items: lines(c).map(
      (l, n) => ({ id: ids(c)[n], text: `Please provide the signed and dated copy for ${l.split(' — ')[0]}` })) }
      ).slice(0, 3000)), {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.phrase!({ dealId: 'd', items: points(240) }));
    expect(out).toEqual(points(240).map(
      (p, k) => `Please provide the signed and dated copy for [${p.kind}] Point ${k + 1}`));
  });
  it('words before the JSON, a stray quote in a question, a reply that is no JSON, and a run for part of a deal',
    async () => {
    const full = (c: Call) => JSON.stringify(
      { items: lines(c).map((l, n) => ({ id: ids(c)[n],
      text: `Please provide the signed and dated copy for ${l.split(' — ')[0]}` })) });
    const want = (n: number) => points(n).map(
      (p, k) => `Please provide the signed and dated copy for [${p.kind}] Point ${k + 1}`);
    // brackets in the words before the JSON are not its end: nothing half-written is kept, and the parts come down to
    // what fits
    // a reply stops at 4,000 characters: about 36 questions, each under its record id (#1162)
    const stop = (text: string) => text.slice(0, 4000);
    const preface = 'Here are the questions for the [gap] and [finding] points:\n```json\n';
    const prefaced = (c: Call) => stop(`${preface}${full(c)}`);
    const s = setup((c) => (!isPhrase(c) ? {} : prefaced(c)), {}, { shared: new Mem(), installId: 'pc' });
    expect(val(await s.ai.phrase!({ dealId: 'd', items: points(2000) }))).toEqual(want(2000));
    const sizes = s.calls.filter(isPhrase).map((c) => lines(c).length);
    expect(sizes.length).toBeLessThan(80); expect(Math.max(...sizes.slice(4))).toBeLessThan(120);
    // the same when those words name the field, and the size is kept for the run: far fewer calls than asking 120
    // each time
    const named = (c: Call) => stop(`Here is the "items" list you asked for:\n${full(c)}`);
    const s2 = setup((c) => (!isPhrase(c) ? {} : named(c)), {}, { shared: new Mem(), installId: 'pc' });
    expect(val(await s2.ai.phrase!({ dealId: 'd', items: points(2000) }))).toEqual(want(2000));
    expect(s2.calls.filter(isPhrase).length).toBeLessThan(80);
    // a model that answers only its first 50 points and closes the reply is asked 50 at a time from then on
    const s3 = setup((c) => { if (!isPhrase(c)) return {};
      const r = answer(c);
      r.items = r.items.slice(0, 50);
      return r; }, {}, { shared: new Mem(), installId: 'pc' });
    val(await s3.ai.phrase!({ dealId: 'd', items: points(2000) }));
    // each call still gets 50 back, and the points a list's replies left out are asked again together
    expect(s3.calls.filter(isPhrase).length).toBeLessThan(45);
  });

  it('keeps an unescaped quote in a question when the full reply arrives', async () => {
    // a whole reply with an unescaped quote in a question is not taken for one cut off
    const t = setup((c) => (!isPhrase(c) ? {} : `{"items":[${
      lines(c).map((_, n) => `{"id":"${ids(c)[n]}","text":"Please send the 5" pipe spec ${n + 1}"}`).join(',')
      }]}`), {}, { shared: new Mem(), installId: 'pc' });
    expect(val(await t.ai.phrase!({ dealId: 'd', items: points(3) }))[2]).toBe('Please send the 5" pipe spec 3');
    expect(t.calls.filter(isPhrase).length).toBe(1);
    const t2 = setup((c) => (!isPhrase(c) ? {} : `\`\`\`json\n{"items":[${
      lines(c).map((_, n) => `{"id":"${ids(c)[n]}","text":"Please send the 5" pipe spec ${n + 1}"}`).join(',')
      }]}\n\`\`\`\nLet me know if you need more.`), {}, { shared: new Mem(), installId: 'pc' });
    val(await t2.ai.phrase!({ dealId: 'd', items: points(3) })); expect(t2.calls.filter(isPhrase).length).toBe(1);
    // one reply that is no JSON at all, on a run of two points, does not make later runs smaller
    let once = true;
    const u = setup((c) => { if (!isPhrase(c)) return {};
      if (once) { once = false;
      return 'I am not sure what you mean.'; }
      return answer(c); }, {}, { shared: new Mem(), installId: 'pc' });
    val(await u.ai.phrase!({ dealId: 'd', items: points(2) }));
    const before = u.calls.length; val(await u.ai.phrase!({ dealId: 'e', items: points(2000) }));
    expect(u.calls.slice(before).filter(isPhrase).length).toBe(17);
    // a run for some of a deal's points that succeeds leaves what a failed run (here, a service error) phrased for
    // the others
    const bad = (c: Call) => lines(c).some((l) => l.startsWith('[gap] Point 1999 '));
    const v = setup((c) => { if (!isPhrase(c)) return {};
      if (bad(c)) throw new Error('boom');
      return answer(c); }, {}, { shared: new Mem(), installId: 'pc' });
    expect((await v.ai.phrase!({ dealId: 'd', items: points(2000) })).ok).toBe(false);
    val(await v.ai.phrase!({ dealId: 'd', items: points(100) }));
    const from = v.calls.filter(isPhrase).length;
    expect((await v.ai.phrase!({ dealId: 'd', items: points(2000) })).ok).toBe(false);
    // the 100 handed over and the 80 of the part that failed, not all 2,000; the failing part is asked twice more,
    // quietly (Retries)
    expect(v.calls.filter(isPhrase).slice(from).map((c) => lines(c).length)).toEqual([120, 60, 60, 60]);
  });
  it(
    'a run in which no point gets a question fails, saying why; a point left out among answered ones is set ' +
    'aside; another error fails once its retries are used up',
    async () => {
    const s = setup((c) => (isPhrase(c) ? cut() : {}), {}, { shared: new Mem(), installId: 'pc' });
    const r = await s.ai.phrase!({ dealId: 'd', items: points(3) });
    expect(r.ok).toBe(false);
    // Decision: No error is thrown away. The service's own cut-off message rides with the fixed words.
    if (!r.ok) expect(r.error.message).toBe(`${PROVIDER}’s reply was cut off, so nothing was added (cut off)`);
    // the first point cut off is asked alone, cut off again set aside, and so for each (parts.ts)
    expect(s.calls.filter(isPhrase).map((c) => lines(c).length)).toEqual([3, 1, 2, 1, 1]);
    const t = setup((c) => (isPhrase(c) ? 'not JSON at all' : {}), {}, { shared: new Mem(), installId: 'pc' });
    const q = await t.ai.phrase!({ dealId: 'd', items: points(3) });
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.error.message).toBe(`${PROVIDER}’s reply could not be read, so nothing was added`);
    const v = setup((c) => (isPhrase(c) ? { items: ids(c).slice(1).map((id) => ({ id, text: 'A question' }))
      } : {}), {}, { shared: new Mem(), installId: 'pc' });
    const w = await v.ai.phrase!({ dealId: 'd', items: points(3) });
    expect(val(w)).toEqual([null, 'A question', 'A question']);
    const x = setup((c) => (isPhrase(c) ? { items: [] } : {}), {}, { shared: new Mem(), installId: 'pc' });
    const y = await x.ai.phrase!({ dealId: 'd', items: points(3) });
    expect(y.ok).toBe(false);
    if (!y.ok) expect(y.error.message).toBe(`${PROVIDER} left a point without a question, so nothing was added`);
    const u = setup((c) => { if (isPhrase(c)) throw new Error('boom');
      return {}; }, {}, { shared: new Mem(), installId: 'pc' });
    const e = await u.ai.phrase!({ dealId: 'd', items: points(250) });
    expect(e.ok).toBe(false);
    expect(u.calls.filter(isPhrase).length).toBe(3);      // asked twice more, quietly (Retries), then the run fails
  });
  describe('sized to the model\'s limits, with the shared quiet retry (#1109)', () => {
    const stage = (reply: (c: Call, k: number) => unknown) => {
      let k = 0;
      return setup((c) => (isPhrase(c) ? reply(c, k++) : {}), {}, { shared: new Mem(), installId: 'pc' });
    };
    const want = (n: number) => points(n).map((p, k) => `Q for [${p.kind}] Point ${k + 1}`);
    it('a point never phrased among 2,000 is offered for Retry, and every other point is phrased', async () => {
      const s = stage((c) => ({ items: answer(c).items.filter((x) => !x.text.endsWith(' Point 777')) }));
      const out = val(await s.ai.phrase!({ dealId: 'd', items: points(2000) }));
      expect(out).toEqual(want(2000).map((q, k) => (k === 776 ? null : q)));
      // Retry asks for that point alone, and it fails again, saying why
      const before = s.calls.filter(isPhrase).length;
      const again = await s.ai.phrase!({ dealId: 'd', items: [points(2000)[776]] });
      const asked = s.calls.filter(isPhrase).slice(before).map(lines);
      expect(asked).toEqual([['[gap] Point 777 — needed: The signed copy 777']]);
      expect(again.ok).toBe(false);
    });
    it('30 empty replies in a row, then good ones, still phrase every point', async () => {
      const s = stage((c, k) => (k < 30 ? { items: [] } : answer(c)));
      expect(val(await s.ai.phrase!({ dealId: 'd', items: points(2000) }))).toEqual(want(2000));
    });
    it('a part whose every reply is empty is halved down to single points: at most 2 x 64 - 1 asks', async () => {
      const s = stage(() => ({ items: [] }));
      const r = await s.ai.phrase!({ dealId: 'd', items: points(64) });
      const asked = s.calls.filter(isPhrase).map((c) => lines(c).length);
      expect(asked[0]).toBe(64);
      expect(asked.length).toBeLessThanOrEqual(127);
      expect(asked.filter((n) => n === 1).length).toBe(64);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.message).toBe(`${PROVIDER} left a point without a question, so nothing was added`);
    });
    it('a service that cannot be reached fails the run, and what came back is kept for asking again', async () => {
      const down = () => { throw Object.assign(new Error('offline'), { code: 'unreachable' }); };
      let up = false;
      const s = stage((c, k) => (up || k === 0 ? answer(c) : down()));
      expect((await s.ai.phrase!({ dealId: 'd', items: points(240) })).ok).toBe(false);
      expect(s.calls.filter(isPhrase).length).toBe(2);
      up = true;
      expect(val(await s.ai.phrase!({ dealId: 'd', items: points(240) }))).toEqual(want(240));
      const again = s.calls.filter(isPhrase).slice(2).flatMap(lines).map((l) => Number(/Point (\d+)/.exec(l)![1]));
      expect(again.sort((a, b) => a - b)).toEqual(range(121, 241));
    });
  });
});
