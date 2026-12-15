import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { setup, val, Mem, type Call } from './reviewKit';
import { recordId, lines, asking, isSame } from './checklistImportAiKit';
// The fast model's two calls as a checklist is brought in: rewording, and items that ask for the same thing. Rewording
// asks in parts of 120; the duplicate check asks about a list of deal size in one call, and a longer one in parts. These
// check that the model's numbers come back as the right places in the whole list, and that what answered is kept.

vi.setConfig(processDeadlines('testTimeout'));

const isReword = (c: Call) => c.prompt.includes('Propose new wording');
const items = (n: number) => Array.from({ length: n }, (_, i) => `Item ${i + 1} is in place`);

describe('rewording a checklist being brought in', () => {
  it('asks in parts of 120 and gives each suggestion its place in the whole list; numbers out of range, unchanged wording and repeats are left out', async () => {
    const s = setup((c) => {
      if (!isReword(c)) return {};
      const shown = lines(c);
      return { items: [{ n: 2, text: `${shown[1]}, signed`, why: 'unclear' }, { n: 2, text: 'again', why: 'repeat' }, { n: 1, text: shown[0], why: 'same' }, { n: shown.length + 1, text: 'out of range' }, { n: 'x', text: 'not a number' }] };
    }, {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.reword!({ items: items(250) }));
    const asked = s.calls.filter(isReword).map((c) => lines(c).length);
    expect(asked).toEqual([120, 120, 10]);
    expect(out.map((r) => [r.at, r.text])).toEqual([[1, 'Item 2 is in place, signed'], [121, 'Item 122 is in place, signed'], [241, 'Item 242 is in place, signed']]);
  });
  it('asks for standalone conditions and accepts only valid split proposals', async () => {
    const parts = ['  The agreement is signed. ', 'Insurance is in place.', 'The deposit is $100.'];
    const s = setup((c) => {
      if (!isReword(c)) return {};
      return { items: [
        { n: 2, parts },
        { n: 3, parts: [] },
        { n: 4, parts: ['Only one'] },
        { n: 5, parts: ['Valid', '  '] },
        { n: 6, parts: ['Valid', 42] },
        { n: 7, parts: ['Valid', ` ${lines(c)[6]} `] },
        { n: 8, text: 'Rewrite', parts },
        { n: 9, texts: parts },
        { n: 10, text: 'The report is complete.' },
      ] };
    }, {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.reword!({ items: items(240) }));
    expect(out).toEqual([
      { at: 1, parts }, { at: 9, text: 'The report is complete.' },
      { at: 121, parts }, { at: 129, text: 'The report is complete.' },
    ]);
    const prompt = s.calls.find(isReword)!.prompt;
    expect(prompt).toMatch(/independent conditions joined by “and”/);
    expect(prompt).toContain('stand alone');
    expect(prompt).toContain('Keep its meaning exactly');
    expect(prompt).toContain('keep every figure');
    expect(prompt).toContain('"parts"');
    expect(prompt).toContain('"text"');
    expect(prompt).not.toMatch(/wetlands|section 404|if applicable/i);
  });

  it('uses the cell target for each completed split part in a cut reply', async () => {
    const cut = `{"items":[{"n":1,"parts":["Valid","${'x'.repeat(40_000)}"]},{"n":2,"parts":["Ti`;
    const s = setup((c) => (isReword(c) ? cut : {}), {}, { shared: new Mem(), installId: 'pc' });
    expect(await s.ai.reword!({ items: items(2) })).toMatchObject({
      ok: false, error: { kind: 'failed', cause: expect.stringContaining('over its length target') },
    });
  });

  it('retries a split cut off before its last part', async () => {
    const parts = ['The report is complete.', 'The report is signed.'];
    const cut = '{"items":[{"n":1,"text":"First complete."},{"n":2,"parts":["The report is complete.","The rep';
    const s = setup((c) => {
      if (!isReword(c)) return {};
      return lines(c).length === 2 ? cut : { items: [{ n: 1, parts }] };
    }, {}, { shared: new Mem(), installId: 'pc' });
    expect(val(await s.ai.reword!({ items: items(2) }))).toEqual([
      { at: 0, text: 'First complete.' }, { at: 1, parts },
    ]);
    expect(s.calls.filter(isReword).map(lines)).toEqual([items(2), [items(2)[1]]]);
  });
  it('a reply that cannot be read fails the whole review, so nothing half-asked is shown', async () => {
    const s = setup((c) => (isReword(c) ? 'not JSON at all' : {}), {}, { shared: new Mem(), installId: 'pc' });
    const r = await s.ai.reword!({ items: items(3) });
    expect(r.ok).toBe(false); if (!r.ok) expect(r.error.kind).toBe('failed');
  });
});

describe('items that ask for the same thing', () => {
  it('asks about the list and the general list in one call, and maps each pair back to its place, once each', async () => {
    const mine = items(130); const general = ['General A is in place', 'General B is in place'];
    const s = setup((c) => (!isSame(c) ? {} : { pairs: [{ a: 1, b: 121, why: 'same' }, { a: 121, b: 1, why: 'same again' }, { a: 2, b: 132, why: 'same' }, { a: 125, b: 131 }, { a: 3, b: 3 }, { a: 999, b: 1 }, { a: 'x', b: 2 }] }), {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.sameMeaning!({ items: mine, against: general }));
    expect(s.calls.filter(isSame).map((c) => [asking(c), lines(c).length])).toEqual([[130, 132]]);
    expect(out.pairs.map((p) => [p.a, p.b, p.inAgainst])).toEqual([[0, 120, false], [1, 1, true], [124, 0, true]]);
  });
});

describe('what the duplicate check and the question wording keep as written', () => {
  it('keeps the reason a pair is given as written, with no cut', async () => {
    const why = ` same\n  thing ${'long '.repeat(40)}\t`;
    const s = setup((c) => (isSame(c) ? { pairs: [{ a: 1, b: 2, why }] } : {}), {}, { shared: new Mem(), installId: 'pc' });
    const out = val(await s.ai.sameMeaning!({ items: items(2), against: [] }));
    expect(out.pairs.map((p) => p.why)).toEqual([why]);
  });
});

describe('model-written text is kept whole up to one Excel cell (#1104)', () => {
  const isPhrase = (c: Call) => c.prompt.includes('Write one question for the counterparty');
  const point = [{ kind: 'gap' as const, id: recordId('gap', 0), what: 'Point 1', need: 'The signed copy' }];
  const stand = { shared: new Mem(), installId: 'pc' };
  const phraseWith = (text: string) => setup(
    (c) => (isPhrase(c) ? { items: [{ id: point[0].id, text }] } : {}),
    {},
    stand,
  );
  const sentence = 'Please send the signed and dated copy. ';
  it('keeps a 2,500-character question whole', async () => {
    const text = 'q'.repeat(2500);
    expect(val(await phraseWith(text).ai.phrase!({ dealId: 'd', items: point }))).toEqual([text]);
  });
  it('asks again for a 40,000-character question, and keeps the shorter one whole', async () => {
    const text = sentence.repeat(1000);
    let n = 0;
    const answer = () => ({ items: [{ id: point[0].id, text: n === 1 ? text : 'Please send it.' }] });
    const s = setup((c) => (isPhrase(c) ? (++n, answer()) : {}), {}, stand);
    expect(val(await s.ai.phrase!({ dealId: 'd', items: point }))).toEqual(['Please send it.']);
    expect(n).toBeGreaterThan(1);
    expect(s.calls.filter(isPhrase)[1].prompt).toContain('Your last reply had a text over 29,490 characters');
  });
  it('never saves a question that is over the target on every try, cut or whole', async () => {
    const r = await phraseWith(sentence.repeat(1000)).ai.phrase!({ dealId: 'd', items: point });
    expect(!r.ok && r.error.kind).toBe('failed');                                // shown to the person, with Retry
    expect(!r.ok && r.error.message).toBeTruthy();
  });
  it('a reply cut off after a whole 40,000-character reworded item does not offer that item', async () => {
    const text = 'Wetlands delineation complete. '.repeat(1300);
    const cutOff = `{"items": [{"n": 1, "text": "${text}"}, {"n": 2, "text": "Insurance is in place."},`
      + ' {"n": 3, "text": "Ti';
    let n = 0;
    const second = { items: [{ n: 1, text: 'Insurance is in place.' }] };
    const s = setup((c) => (isReword(c) ? (++n === 1 ? cutOff : second) : {}), {}, stand);
    const r = await s.ai.reword!({ items: ['Wetlands', 'Insurance', 'Title'] });
    const offered = r.ok ? r.value : [];
    expect(offered.some((x) => (x.text?.length ?? 0) > 29_490)).toBe(false);             // never offered, cut or whole
    expect(r.ok || r.error.kind === 'failed').toBe(true);                        // and if it fails, the person is told
  });
  it('keeps a 700-character reworded item whole', async () => {
    const text = 'Wetlands delineation complete. '.repeat(22).trim();
    const s = setup((c) => (isReword(c) ? { items: [{ n: 1, text, why: 'unclear' }] } : {}), {}, stand);
    expect(val(await s.ai.reword!({ items: ['Wetlands'] }))[0].text).toBe(text);
  });
  it('asks again for a 40,000-character reworded item, and fails the review if every try is over', async () => {
    const text = 'Wetlands delineation complete. '.repeat(1300);
    let n = 0;
    const shorter = 'Wetlands delineation is complete.';
    const answer = () => ({ items: [{ n: 1, text: n === 1 ? text : shorter }] });
    const once = setup((c) => (isReword(c) ? (++n, answer()) : {}), {}, stand);
    expect(val(await once.ai.reword!({ items: ['Wetlands'] }))).toEqual([{ at: 0, text: shorter }]);
    expect(once.calls.filter(isReword)[1].prompt).toContain('Your last reply had a text over 29,490 characters');
    const never = setup((c) => (isReword(c) ? { items: [{ n: 1, text }] } : {}), {}, stand);
    const r = await never.ai.reword!({ items: ['Wetlands'] });
    // the review fails, shown to the person
    expect(!r.ok && r.error.kind).toBe('failed');
    expect(!r.ok && r.error.message).toBeTruthy();
  });
  it('asks for no reason on a rewording, and returns none even when the model gives one', async () => {
    const why = ` clear\n  reason ${'long '.repeat(40)}\t`;
    const s = setup((c) => (isReword(c) ? { items: [{ n: 1, text: 'Wetlands delineation is complete', why }] } : {}), {}, stand);
    expect(val(await s.ai.reword!({ items: ['Wetlands'] }))).toEqual([{ at: 0, text: 'Wetlands delineation is complete' }]);
    expect(s.calls.find(isReword)!.prompt).not.toContain('"why"');
  });
});

it('shows the provider’s spend-cap message when checklist comparison cannot begin', async () => {
  const message = 'Budget reached. Resets at 00:00 UTC.';
  const error = Object.assign(new Error(message), { code: 'unreachable', reason: 'quota' });
  const s = setup(() => { throw error; }, {});
  const result = await s.ai.sameMeaning!({ items: ['Liquidity tests', 'Minimum cash covenants'], against: [] });
  expect(result).toEqual({
    ok: false, error: { kind: 'unreachable', reason: 'quota', message: `claude (fast): ${message}` },
  });
});
