// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { tooLong } from '../../src/backend/limits';
import { processDeadlines } from '../setup/processDeadlines';
import { capped, isCheck, listOf, okReply, room, searchForMargin } from './cutOffKit';
import { type Call, deal, finding, itemsIn, Mem, nth, recordMatches, setup, val } from './reviewKit';

vi.setConfig(processDeadlines('testTimeout'));

describe('limits the service sets', () => {
  it('the check sizes its parts to the output limit the service reports', async () => {
    const shared = new Mem();
    const s = setup(okReply, room(), { shared, installId: 'pc', checklist: listOf(40) });
    await deal(s.repo);
    s.svc.outputLimit = () => 1000; // 60% of 1,000 tokens at 250 a settled item: 2 a call.
    val(await s.ai.firstPass('d1'));
    const sizes = s.calls.filter((c) => isCheck(c.prompt)).map((c) => itemsIn(c).length);
    expect(sizes.length).toBeGreaterThan(0);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(2);
  });

  it('rewording sizes its parts to the input limit the service reports as well', async () => {
    const reword = (call: Call) => (call.prompt.includes('Propose new wording') ? { items: [] } : {});
    const s = setup(reword, {}, { shared: new Mem(), installId: 'pc' });
    s.svc.inputLimit = () => 4000; // About 200 short items would fit, so the cap of 120 holds.
    val(await s.ai.reword!({ items: Array.from({ length: 240 }, (_, i) => `Item ${i + 1} is in place`) }));
    expect(s.calls.length).toBe(2);
    const longItems = setup(reword, {}, { shared: new Mem(), installId: 'pc' });
    longItems.svc.inputLimit = () => 4000; // About 104 tokens per long item: 23 a call.
    const text = 'the executed agreement is in place and in force '.repeat(6);
    val(await longItems.ai.reword!({ items: Array.from({ length: 240 }, (_, i) => `Item ${i + 1}: ${text}`) }));
    const sizes = longItems.calls.map((call) => call.prompt.split('\n').filter((line) => /^\d+: /.test(line)).length);
    expect(sizes.slice(0, 2)).toEqual([23, 23]);
  });

  it('a request refused as too long is asked again with the likeliest half of the documents', async () => {
    const s = setup(
      searchForMargin((c) => ({ text: 'The margin is 2.25%. [^1]', sources: [{ doc: nth(c, 1), page: 3 }] })),
      room(),
    );
    await deal(s.repo);
    const complete = s.svc.complete.bind(s.svc);
    s.svc.complete = async (input) => {
      if ((input.files?.length ?? 0) > 1) throw tooLong('too long', 400);
      return complete(input);
    };
    const answer = val(await s.ai.answer({
      dealId: 'd1', message: 'What margin applies under the credit agreement and the term sheet?',
      history: [], model: 'standard',
    }));
    expect((answer as { text: string }).text).toContain('2.25%');
    const asked = s.calls.filter((c) => c.prompt.startsWith('Documents:')).map((c) => c.files.length);
    expect(asked.at(-1)).toBe(1);
  });

  it('a memo rates 150 open findings whatever the output limit, keeping each rating that came back whole', async () => {
    const s = setup(() => ({}), {}, {});
    await deal(s.repo);
    for (let k = 0; k < 150; k++) await finding(s.repo, `f_${k}`, `Point ${k} differs`);
    const rated = (c: Call) => ({ ratings: recordMatches(c.prompt).map((m) => ({ id: m[1], rating: 'Medium' })) });
    s.svc.script = (c) => JSON.stringify(
      c.prompt.startsWith('Rate each of these open findings') ? rated(c) : { paragraphs: ['A project.'] },
    );
    const cut = capped(s, 400, 'flagged', (p) => p.startsWith('Rate each'));
    const m = val(await s.ai.memo!('d1'));
    expect(cut.n).toBeGreaterThan(0);
    expect(Object.keys(m.ratings).length).toBe(150);
  });
});
