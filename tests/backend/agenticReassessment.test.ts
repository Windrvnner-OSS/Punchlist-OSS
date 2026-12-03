// @vitest-environment node
// Reassessment reads cited and agent-selected evidence, carrying the revision across batches.
import { describe, it, expect } from 'vitest';
import { fixtureQuote, quoted } from './aiKit';
import { fromStoreName } from '../../src/backend/storeKeeper';
import { agentReads, deal, doc, finding, sentNames, setup, val, type Call } from './reviewKit';
import { agentThatReads, CREDIT, isRecheck, NOTICE, SOURCES, TITLE, WORDY } from './recheckFixtures';

const attachedNames = (call: Call) => call.files.map((file) => fromStoreName(file.name)!.name);
const evidence = (start: number, count: number, title: string) =>
  Array.from({ length: count }, (_, index) => doc(start + index, `${title} ${index + 1}.pdf`));
const source = (record: ReturnType<typeof doc>) => quoted({
  doc: record.name, loc: 'p. 1', docId: record.docId,
});
const cite = (record: ReturnType<typeof doc>, page = 1) => quoted({ doc: record.docId, page });
const revision = (record: ReturnType<typeof doc>, body = 'Terms remain. [1]') => ({
  body: [body], sources: [cite(record)],
});

async function reassessment(
  own: ReturnType<typeof doc>[], script: Parameters<typeof setup>[0],
  options: Parameters<typeof setup>[2], recs = { d1: own },
) {
  const s = setup(script, recs, { agent: agentThatReads(recs, []), ...options });
  await deal(s.repo);
  await finding(s.repo, 'f_1', TITLE, { sources: own.map(source) });
  return { ...s, run: () => s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }) };
}

describe('a reassessment picks nothing by shared words', () => {
  it('reads what the finding cites and what the agent chose, and asks for no pick', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const s = setup(() => revision(CREDIT, 'Still so. [1]'), recs, {
      agent: agentThatReads(recs, [NOTICE.name]),
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: SOURCES });
    await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    expect(s.calls.length).toBeGreaterThan(0);
    expect(sentNames(s.calls[0])).toEqual(['Credit Agreement.pdf', 'Waiver letter.pdf']);
  });

  it('says the service could not be reached when the agent cannot run', async () => {
    const recs = { d1: [CREDIT, NOTICE, WORDY] };
    const down = () => Object.assign(new Error('The service could not be reached'), { code: 'unreachable' });
    const s = setup(() => ({ body: ['No revision. [absent]'], sources: [] }), recs, {
      agent: (c: Call) => { if (isRecheck(c)) throw down(); return agentReads(recs)(c); },
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: SOURCES });
    const r = await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    expect(r.ok).toBe(false);
    expect(s.calls).toEqual([]);
  });

  it('keeps the finding’s own documents first and never sends more than the call holds', async () => {
    const extra = [4, 5, 6, 7].map((n) => doc(n, `Agent pick ${n}.pdf`, { summary: `Read by the agent ${n}.` }));
    const recs = { d1: [CREDIT, ...extra] };
    const s = setup(() => ({ body: ['No revision. [absent]'], sources: [] }), recs, {
      width: 3, agent: agentThatReads(recs, extra.map((r) => r.name)),
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: SOURCES });
    await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    const sent = sentNames(s.calls[0]);
    expect(sent.length).toBeLessThanOrEqual(3);
    expect(sent).toContain('Credit Agreement.pdf');
  });

  it('reads every one of the finding’s own documents even when they exceed the call width', async () => {
    const own = Array.from({ length: 5 }, (_, i) => doc(100 + i, `Cited ${i}.pdf`));
    const recs = { d1: [CREDIT, ...own] };
    const s = await reassessment(own, () => revision(own[0]), { width: 2 }, recs);
    const result = await s.run();
    expect(s.calls.map(attachedNames)).toEqual([
      [own[0].name, own[1].name], [own[2].name, own[3].name], [own[4].name],
    ]);
    expect(result.ok).toBe(true);
  });

  it('reads a 1,000-document room in six batches and keeps first-batch citations in the final reply', async () => {
    const own = evidence(100, 9, 'Facility agreement');
    const picked = evidence(200, 33, 'Lender consent');
    const distractors = evidence(300, 958, 'Lock-up correspondence');
    const recs = { d1: [...own, ...picked, ...distractors] };
    const s = await reassessment(own, (_call, number) => ({
      body: number >= 6 ? ['Final terms. [2] [3]'] : [`Revision ${number}. [1] [2]`],
      sources: number >= 6
        ? [cite(own[0], number === 6 ? 41 : 1), cite(own[0]), cite(own[1])]
        : [cite(own[0]), cite(own[1])],
      need: ['Additional lender correspondence'],
    }), { agent: agentThatReads(recs, picked.map((record) => record.name)) }, recs);
    const result = await s.run();
    const evidenceCalls = s.calls.slice(0, 6);
    expect(s.agentCalls.flatMap(sentNames)).toEqual(expect.arrayContaining(picked.map((record) => record.name)));
    expect(evidenceCalls.map((call) => call.files.length)).toEqual([8, 8, 8, 8, 8, 2]);
    expect(evidenceCalls.flatMap(attachedNames)).toEqual([...own, ...picked].map((record) => record.name));
    expect(evidenceCalls[0].prompt).toContain('As written: As written. [1]');
    for (const [index, call] of evidenceCalls.slice(1).entries()) {
      expect(call.prompt).toContain(`As written: Revision ${index + 1}. [1] [2]`);
      const firstCitation = `[1] ${own[0].docId}: ${own[0].name}, p. 1 — ${fixtureQuote}`;
      expect(call.prompt).toContain(`${firstCitation}\n[2] ${own[1].docId}`);
    }
    expect(s.calls).toHaveLength(7);
    expect(attachedNames(s.calls[6])).toEqual(attachedNames(evidenceCalls[5]));
    expect(s.calls[6].prompt).toContain('Source 1 needs a valid document and page or cell.');
    expect(val(result)).toEqual({ body: ['Final terms. [1] [2]'], sources: own.slice(0, 2).map(source) });
  });

  it.each([false, true])('attaches a listed clean draft once across calls (clean first: %s)', async (cleanFirst) => {
    const blackline = doc(71, 'Credit Agreement (blackline).pdf');
    const other = evidence(100, 39, 'Lender consent');
    const own = cleanFirst
      ? [CREDIT, ...other.slice(0, 7), blackline]
      : [blackline, ...other.slice(0, 7), CREDIT];
    const picked = other.slice(7);
    const recs = { d1: [...own, ...picked, ...evidence(300, 959, 'Lock-up correspondence')] };
    const s = await reassessment(own, () => revision(CREDIT), {
      width: 8, agent: agentThatReads(recs, picked.map((record) => record.name)),
    }, recs);

    const result = await s.run();
    const names = [CREDIT, blackline, ...other].map((record) => record.name);
    expect(s.calls.map(attachedNames)).toEqual(
      Array.from({ length: 6 }, (_, index) => names.slice(index * 8, (index + 1) * 8)),
    );
    expect(result.ok).toBe(true);
  });

  it('rejects a never-sent citation on a later batch and retries with the same evidence', async () => {
    const own = [CREDIT, NOTICE];
    const s = await reassessment(own, (_call, number) => revision(number === 2 ? WORDY : CREDIT), {
      width: 1,
    }, { d1: [...own, WORDY] });
    const result = await s.run();
    expect(s.calls.map(attachedNames)).toEqual([[CREDIT.name], [NOTICE.name], [NOTICE.name]]);
    expect(s.calls[2].prompt).toContain(s.calls[1].prompt);
    expect(s.calls[2].prompt).toContain(`"${WORDY.docId}", which you were not given`);
    expect(val(result).sources).toEqual([source(CREDIT)]);
  });

  it('sends back a missing quote and accepts a correction citing only an earlier batch', async () => {
    const s = await reassessment([CREDIT, NOTICE], (_call, number) => number === 2
      ? { body: ['Terms remain. [1]'], sources: [{ doc: CREDIT.docId, page: 1 }] }
      : revision(CREDIT), { width: 1 });
    const result = await s.run();
    expect(s.calls.map(attachedNames)).toEqual([[CREDIT.name], [NOTICE.name], [NOTICE.name]]);
    expect(s.calls[2].prompt).toContain('needs a quote');
    expect(val(result).sources).toEqual([source(CREDIT)]);
  });

  it('retries an empty middle batch on Standard, then continues from the Thorough reply', async () => {
    const s = await reassessment([CREDIT, NOTICE, WORDY], (call) => {
      if (!attachedNames(call).includes(NOTICE.name)) return revision(CREDIT);
      return call.model === 'thorough' ? revision(CREDIT, 'Thorough revision. [1]') : { body: [], sources: [] };
    }, { width: 1 });
    const result = await s.run();
    expect(s.calls.map((call) => call.model)).toEqual(['standard', 'standard', 'standard', 'thorough', 'standard']);
    expect(s.calls[4].prompt).toContain('As written: Thorough revision. [1]');
    expect(val(result).sources).toEqual([source(CREDIT)]);
  });

  it('leaves the stored finding unchanged when the final batch has no usable reply', async () => {
    const s = await reassessment([CREDIT, NOTICE], (call) =>
      attachedNames(call).includes(NOTICE.name) ? { body: [], sources: [] } : revision(CREDIT), { width: 1 });
    const before = await s.repo.get('finding', 'f_1');
    const result = await s.run();
    expect(s.calls.map(attachedNames)).toEqual([[CREDIT.name], [NOTICE.name], [NOTICE.name], [NOTICE.name]]);
    expect(result.ok).toBe(false);
    expect(await s.repo.get('finding', 'f_1')).toEqual(before);
  });

  it.each([false, true])('retries both halves of a refused second batch (singleton refusal: %s)', async (terminal) => {
    const own = evidence(100, 16, 'Facility agreement');
    const last = own[12].name;
    const s = await reassessment(own, (call) => {
      const names = attachedNames(call);
      if (names.includes(last) && (terminal || names.length > 4)) {
        throw Object.assign(new Error('Too long'), { code: 'toolong' });
      }
      return revision(own[0], names.includes(own[8].name) ? 'Leading half. [1]' : 'Terms remain. [1]');
    }, { width: 8 });
    const before = await s.repo.get('finding', 'f_1');
    const result = await s.run();
    expect(s.calls.slice(0, 4).map((call) => call.files.length)).toEqual([8, 8, 4, 4]);
    expect(s.calls[3].prompt).toContain('As written: Leading half. [1]');
    if (terminal) {
      expect(s.calls.some((call) => call.files.length === 1 && attachedNames(call)[0] === last)).toBe(true);
      expect(result.ok).toBe(false);
      expect(await s.repo.get('finding', 'f_1')).toEqual(before);
    } else {
      expect(s.calls).toHaveLength(4);
      expect([0, 2, 3].flatMap((index) => attachedNames(s.calls[index]))).toEqual(own.map((record) => record.name));
      expect(val(result).sources).toEqual([source(own[0])]);
    }
  });

  it.each([1, 2])('keeps a blackline with its clean draft at width %s', async (width) => {
    const blackline = doc(71, 'Credit Agreement (blackline).pdf');
    const s = await reassessment([NOTICE, blackline], () => revision(NOTICE), { width }, {
      d1: [NOTICE, blackline, CREDIT],
    });
    const result = await s.run();
    expect(s.calls.map(attachedNames)).toEqual([[NOTICE.name], [CREDIT.name, blackline.name]]);
    expect(result.ok).toBe(true);
  });

  it('fails a refused blackline pair without retrying either document alone', async () => {
    const blackline = doc(71, 'Credit Agreement (blackline).pdf');
    const s = await reassessment([NOTICE, blackline], (call) => {
      if (attachedNames(call).includes(blackline.name)) {
        throw Object.assign(new Error('Too long'), { code: 'toolong' });
      }
      return revision(NOTICE);
    }, { width: 1 }, { d1: [NOTICE, blackline, CREDIT] });
    const result = await s.run();
    expect(s.calls.map(attachedNames)).toEqual([[NOTICE.name], [CREDIT.name, blackline.name]]);
    expect(result.ok).toBe(false);
  });

  it('fails when a later batch leaves an indexed file unopened', async () => {
    const own = [CREDIT, NOTICE, WORDY];
    const s = await reassessment(own, () => revision(CREDIT), {
      width: 2,
      wanted: async (_deal, ids) => [CREDIT, NOTICE].filter((record) => ids.includes(record.docId))
        .map(({ docId, name }) => ({ docId, name, read: () => new TextEncoder().encode(name) })),
    });
    const before = await s.repo.get('finding', 'f_1');
    expect((await s.run()).ok).toBe(false);
    expect(s.calls.map(attachedNames)).toEqual([[CREDIT.name, NOTICE.name]]);
    expect(await s.repo.get('finding', 'f_1')).toEqual(before);
  });

  it('says there is nothing to reassess it against when it cites nothing and the agent reads nothing', async () => {
    const recs = { d1: [NOTICE, WORDY] };
    const s = setup(() => ({ body: ['No revision. [absent]'], sources: [] }), recs, {
      agent: agentThatReads(recs, []),
    });
    await deal(s.repo);
    await finding(s.repo, 'f_1', TITLE, { sources: [] });
    const r = await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    expect(r.ok).toBe(false);
    expect(s.calls).toEqual([]);
  });
});
