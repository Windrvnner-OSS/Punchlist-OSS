// @vitest-environment node
// The fast model's match of checklist items to the firm's workstreams as a checklist is brought in: items go under
// their headings once, numbered per prompt, and only a name from the list comes back as a place in the whole list.
import { describe, expect, it, vi } from 'vitest';
import { StandInService } from '../../src/backend/service';
import { cutOff } from '../../src/backend/limits';
import { matchPart } from '../../src/backend/workstreamMatchAi';
import { Mem, setup, val, type Call } from './reviewKit';

const WS = ['Legal', 'Real Estate', 'Other'];
const isMatch = (c: Call) => c.prompt.includes('Which workstream');
const options = { shared: new Mem(), installId: 'pc' };
const shown = (c: Call) => [...c.prompt.matchAll(/^\[W(\d+)\] (.+)$/gm)].map((m) => [Number(m[1]), m[2]] as const);
const items = (n: number) => Array.from({ length: n }, (_, at) => ({
  text: `Item ${at + 1} is in place`, section: `Section ${Math.floor(at / 50)}`,
}));

describe('matching checklist items to workstreams', () => {
  it('shows each heading once with its items under it, and the workstream list', async () => {
    const s = setup((c) => (isMatch(c) ? { items: [] } : {}), {}, options);
    await s.ai.matchWorkstreams!({ items: items(100), workstreams: WS });
    const prompt = s.calls.find(isMatch)!.prompt;
    expect(prompt.match(/Section 0/g)).toHaveLength(1);
    expect(prompt.match(/Section 1/g)).toHaveLength(1);
    for (const name of WS) expect(prompt).toContain(name);
  });

  it('marks an item with no heading that follows one with a heading', async () => {
    const s = setup((c) => (isMatch(c) ? { items: [] } : {}), {}, options);
    await s.ai.matchWorkstreams!({
      items: [{ text: 'First', section: 'Project Land' }, { text: 'Second' }], workstreams: WS,
    });
    const prompt = s.calls.find(isMatch)!.prompt;
    expect(prompt).toMatch(/Under "Project Land":\n\[W1\] First\nUnder no heading:\n\[W2\] Second/);
  });

  it('maps an answer back to its place in the list\'s spelling, dropping names that are not on it', async () => {
    const s = setup((c) => (isMatch(c) ? { items: [
      { n: 'W2', workstream: 'real estate' }, { n: 'W1', workstream: 'Legal' }, { n: 'W3', workstream: 'Astrology' },
      { n: 'W99', workstream: 'Legal' }, { n: 'x', workstream: 'Legal' },
    ] } : {}), {}, options);
    const { matches } = val(await s.ai.matchWorkstreams!({ items: items(3), workstreams: WS }));
    expect(matches).toEqual([{ at: 0, workstream: 'Legal' }, { at: 1, workstream: 'Real Estate' }]);
  });

  it('leaves an item unresolved when its handle is answered twice with different names', async () => {
    const s = setup((c) => (isMatch(c) ? { items: [
      { n: 'W1', workstream: 'Legal' }, { n: 'W1', workstream: 'Real Estate' }, { n: 'W2', workstream: 'Legal' },
      { n: 'W2', workstream: 'legal' },
    ] } : {}), {}, options);
    const { matches } = val(await s.ai.matchWorkstreams!({ items: items(2), workstreams: WS }));
    expect(matches).toEqual([{ at: 1, workstream: 'Legal' }]);
  });

  it('asks 2,400 items in parts and gives every answer its place in the whole list', async () => {
    const s = setup((c) => (isMatch(c) ? { items: shown(c).map(([n]) => ({ n: `W${n}`, workstream: 'Legal' })) } : {}),
      {}, options);
    const { matches, missed } = val(await s.ai.matchWorkstreams!({ items: items(2400), workstreams: WS }));
    expect(matches).toHaveLength(2400);
    expect(matches.map((row) => row.at)).toEqual(Array.from({ length: 2400 }, (_, at) => at));
    expect(missed).toBeUndefined();
    expect(s.calls.filter(isMatch).length).toBeGreaterThan(1);
  });

  it('parses each successful workstream reply once across 2,400 items', async () => {
    const raw = '{"items":[]}';
    const s = setup(() => raw, {}, options);
    s.svc.complete = StandInService.prototype.complete.bind(s.svc);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(val(await s.ai.matchWorkstreams!({ items: items(2400), workstreams: WS }))).toEqual({ matches: [] });
      const parts = s.calls.filter(isMatch).length;
      expect(parts).toBeGreaterThan(1);
      expect(parse.mock.calls.filter(([text]) => text === raw)).toHaveLength(parts);
    } finally {
      parse.mockRestore();
    }
  });

  it('parses each successful answer verdict once across 2,000 questions', async () => {
    const raw = '{"verdict":"yes","why":["The answer gives the date."]}';
    const s = setup(() => raw, {}, options);
    s.svc.complete = StandInService.prototype.complete.bind(s.svc);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      for (let index = 0; index < 2000; index++) {
        const result = await s.ai.addresses!({
          dealId: 'd1', question: `What is the date for item ${index}?`, answer: 'January 3',
        });
        expect(val(result)).toEqual({ verdict: 'yes', why: 'The answer gives the date.' });
      }
      expect(parse.mock.calls.filter(([text]) => text === raw)).toHaveLength(2000);
    } finally {
      parse.mockRestore();
    }
  });

  it('parses each repaired answer verdict once across 2,000 questions', async () => {
    const raw = '{"verdict":"yes","why":"The date is given."}';
    const s = setup(() => 'The date is given.', {}, { ...options, fix: () => raw });
    s.svc.complete = StandInService.prototype.complete.bind(s.svc);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      for (let index = 0; index < 2000; index++) {
        const result = await s.ai.addresses!({
          dealId: 'd1', question: `What is the date for item ${index}?`, answer: 'January 3',
        });
        expect(val(result)).toEqual({ verdict: 'yes', why: 'The date is given.' });
      }
      expect(s.fixCalls).toHaveLength(2000);
      expect(parse.mock.calls.filter(([text]) => text === raw)).toHaveLength(2000);
    } finally {
      parse.mockRestore();
    }
  });

  it('keeps the matches of the parts that answered and lists the items of the part that failed', async () => {
    let asked = 0;
    const s = setup((c) => {
      if (!isMatch(c)) return {};
      const answers = shown(c).map(([n]) => ({ n: `W${n}`, workstream: 'Legal' }));
      return ++asked >= 3 ? 'not JSON at all' : { items: answers };
    }, {}, options);
    const { matches, missed } = val(await s.ai.matchWorkstreams!({ items: items(2400), workstreams: WS }));
    expect(matches.length).toBeGreaterThan(0);
    expect(missed?.kind).toBe('failed');
    const placed = new Set(matches.map((row) => row.at));
    expect(missed?.at.length).toBeGreaterThan(0);
    expect(missed!.at.some((at) => placed.has(at))).toBe(false);
    expect(placed.size + missed!.at.length).toBe(2400);
  });

  it('asks again, as every call does, when a reply is valid JSON without a list of items', async () => {
    let asked = 0;
    const s = setup((c) => {
      if (!isMatch(c)) return {};
      return ++asked === 1 ? { items: null } : { items: [{ n: 'W1', workstream: 'Legal' }] };
    }, {}, options);
    const { matches } = val(await s.ai.matchWorkstreams!({ items: items(1), workstreams: WS }));
    expect(matches).toEqual([{ at: 0, workstream: 'Legal' }]);
    expect(s.calls.filter(isMatch)).toHaveLength(2);
  });

  it('asks a part again after a reply that cannot be read, before any item is listed as missed', async () => {
    let asked = 0;
    const s = setup((c) => {
      if (!isMatch(c)) return {};
      return ++asked === 1 ? 'not JSON at all' : { items: [{ n: 'W1', workstream: 'Legal' }] };
    }, {}, options);
    const result = val(await s.ai.matchWorkstreams!({ items: items(1), workstreams: WS }));
    expect(result).toEqual({ matches: [{ at: 0, workstream: 'Legal' }] });
    expect(s.calls.filter(isMatch)).toHaveLength(2);
  });

  it('fails when no part could be read', async () => {
    const s = setup((c) => (isMatch(c) ? 'not JSON at all' : {}), {}, options);
    const result = await s.ai.matchWorkstreams!({ items: items(3), workstreams: WS });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('failed');
  });
});

describe('a part whose reply is cut off', () => {
  const part = items(4);
  const cutAfter = (rows: unknown[]) => async () => {
    throw Object.assign(cutOff('cut'), { partial: { items: rows } });
  };

  it('keeps the whole entries and asks again for the items after the last one named', async () => {
    const rows = [{ n: 'W1', workstream: 'Legal' }, { n: 'W2', workstream: 'Legal' }, { n: 'W3', workstream: 'Le' }];
    const done = await matchPart(part, WS, cutAfter(rows));
    expect([...done.got]).toEqual([[0, 'Legal'], [1, 'Legal']]);
    expect(done.cut).toEqual([2, 3]);
  });

  it('asks again for every item it did not answer, even one before the last whole entry', async () => {
    const rows = [{ n: 'W3', workstream: 'Legal' }, { n: 'W1' }];
    const done = await matchPart(part, WS, cutAfter(rows));
    expect([...done.got]).toEqual([[2, 'Legal']]);
    expect(done.cut).toEqual([0, 1, 3]);
  });

  it('marks the items a whole reply did not name as judged and unplaced', async () => {
    const done = await matchPart(part, WS, async () => ({ items: [{ n: 'W2', workstream: 'Legal' }] }));
    expect([...done.got]).toEqual([[0, ''], [1, 'Legal'], [2, ''], [3, '']]);
    expect(done.cut).toBeUndefined();
  });

  it('asks again for every item when nothing came back whole', async () => {
    const done = await matchPart(part, WS, cutAfter([]));
    expect(done.got.size).toBe(0);
    expect(done.cut).toEqual([0, 1, 2, 3]);
  });
});
