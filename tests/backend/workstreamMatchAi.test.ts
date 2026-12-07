// @vitest-environment node
// The fast model's match of checklist items to the firm's workstreams as a checklist is brought in: items go under
// their headings once, numbered per prompt, and only a name from the list comes back as a place in the whole list.
import { describe, expect, it } from 'vitest';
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

  it('maps an answer back to its place in the list\'s spelling, dropping names that are not on it', async () => {
    const s = setup((c) => (isMatch(c) ? { items: [
      { n: 'W2', workstream: 'real estate' }, { n: 'W1', workstream: 'Legal' }, { n: 'W3', workstream: 'Astrology' },
      { n: 'W99', workstream: 'Legal' }, { n: 'x', workstream: 'Legal' },
    ] } : {}), {}, options);
    const out = val(await s.ai.matchWorkstreams!({ items: items(3), workstreams: WS }));
    expect(out).toEqual([{ at: 0, workstream: 'Legal' }, { at: 1, workstream: 'Real Estate' }]);
  });

  it('asks 2,400 items in parts and gives every answer its place in the whole list', async () => {
    const s = setup((c) => (isMatch(c) ? { items: shown(c).map(([n]) => ({ n: `W${n}`, workstream: 'Legal' })) } : {}),
      {}, options);
    const out = val(await s.ai.matchWorkstreams!({ items: items(2400), workstreams: WS }));
    expect(out).toHaveLength(2400);
    expect(out.map((row) => row.at)).toEqual(Array.from({ length: 2400 }, (_, at) => at));
    expect(s.calls.filter(isMatch).length).toBeGreaterThan(1);
  });

  it('fails whole when a reply cannot be read, so nothing half-asked is shown', async () => {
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

  it('asks again for every item when nothing came back whole', async () => {
    const done = await matchPart(part, WS, cutAfter([]));
    expect(done.got.size).toBe(0);
    expect(done.cut).toEqual([0, 1, 2, 3]);
  });
});
