// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { DocRecord } from '../../src/backend/documents';
import { cutOff } from '../../src/backend/limits';
import { paths } from './fixtures/relecloudRoom';
import { affectsShown, clock, deal, doc, finding, itemsIn, Mem, OK, sentNames, setup, val } from './reviewKit';

const FA = doc(1, 'Credit Agreement.pdf', { summary: 'Senior lending agreement.' });
const TS = doc(2, 'Term Sheet.pdf', { summary: 'Financing terms.' });
const IM = doc(3, 'Information Memorandum.pdf', { summary: 'Overview of the deal.' });
const MODEL = doc(4, 'Base Case Model.xlsx', { summary: 'Financial projections.' });
const TWELVE = {
  broad: Array.from({ length: 12 }, (_, index) => ({
    id: `i${index + 1}`, text: `Point ${index + 1} of the finance documents is in order`,
  })),
  product: [], sector: [],
};

async function arrivalCheck(options: Parameters<typeof setup>[2], docs = [FA, TS, IM, MODEL]) {
  const s = setup((c) => ({ items: itemsIn(c).map((item) => ({ id: item.tag, ...OK(c) })) }),
    { d1: docs }, { checklist: () => TWELVE, describes: true, ...options });
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  const checked = s.calls.length;
  return {
    ...s,
    async arrive(...files: DocRecord[]) {
      s.recs.d1.push(...files);
      val(await s.ai.firstPass('d1'));
      await s.ai.described('d1');
    },
    record: (file: DocRecord) => s.recs.d1.find((r) => r.docId === file.docId)!,
    rechecked: () => s.calls.slice(checked).flatMap(itemsIn).map((item) => item.text),
  };
}

describe('describing arrivals during screening', () => {
  const draft = doc(60, 'Merger Agreement v4.docx');
  const description = { docId: draft.docId, summary: 'The draft sets the closing conditions.', keywords: ['merger'] };
  const impact = `i8 ${draft.docId}`;
  const point8 = 'Point 8 of the finance documents is in order';

  it.each([false, true])('retries only the unresolved arrival batch after later impact = %s', async (recheck) => {
    const files = paths.filter((path) => path.includes('Title Commitment')).slice(0, 101)
      .map((rel, n) => doc(100 + n, rel.split('/').at(-1)!, { rel, pages: 201 }));
    const first = files[0].docId;
    const last = files.at(-1)!;
    const text = 'Borrower delivers hedging confirmation from investment-grade counterparties.';
    const checklist = () => ({ broad: [{ id: 'i8', text }], product: [], sector: [] });
    let refuse = true;
    const s = await arrivalCheck({ checklist, affects: (call) => {
      const docs = new Set(affectsShown(call).docs);
      const rows = files.filter((file) => docs.has(file.docId) && sentNames(call).includes(file.name))
        .map((file) => ({ ...description, docId: file.docId }));
      if (refuse && docs.has(first)) return rows.length ? { results: rows } : {};
      const affected = recheck && docs.has(last.docId) ? [`i8 ${last.docId}`] : [];
      return rows.length ? { results: [...rows, { affected }] } : { affected };
    } });
    await s.arrive(...files);
    const failedBatch = affectsShown(s.affectCalls[0]).docs;
    expect(files.filter((file) => s.record(file).summary)).toHaveLength(101);
    expect(s.affectCalls.flatMap(sentNames)).toContain(last.name);
    expect(s.rechecked()).toEqual(recheck ? [text] : []);
    if (!recheck) val(await s.ai.checkAll({ dealId: 'd1' }));
    refuse = false;
    const prior = s.affectCalls.length;
    await s.arrive();
    expect([...new Set(s.affectCalls.slice(prior).flatMap((call) => affectsShown(call).docs))]).toEqual(failedBatch);
    expect(s.affectCalls.slice(prior).flatMap(sentNames)).toEqual([]);
    const finished = s.affectCalls.length;
    await s.arrive();
    expect(s.affectCalls).toHaveLength(finished);
  });

  it('keeps an unresolved arrival after a completion from an older PC', async () => {
    const shared = new Mem();
    let complete = false;
    const s = await arrivalCheck({ shared, installId: 'newer', affects: (call) => {
      if (call.files.length) return { results: [description] };
      return complete ? { affected: [impact] } : {};
    } });
    await s.arrive(draft);
    const before = s.affectCalls.length;
    shared.append('checks-older-d1.jsonl', `${JSON.stringify({
      v: 1, at: clock(), n: 1000, pc: 'older', done: {
        items: TWELVE.broad.map((item) => item.id), docs: s.recs.d1.map((file) => file.docId), round: 'r_old',
      },
    })}\n`);
    complete = true;
    await s.arrive();
    expect(s.affectCalls.slice(before).map((call) => affectsShown(call).docs)).toEqual([[draft.docId]]);
    expect(s.affectCalls.at(-1)?.prompt).toContain(description.summary);
    const after = s.affectCalls.length;
    await s.arrive();
    expect(s.affectCalls).toHaveLength(after);
  });

  it('stores the 101st description with no impact and reuses it when a copy appears', async () => {
    const archive = Array.from({ length: 96 }, (_, index) =>
      doc(100 + index, `Archive ${index}.pdf`, { summary: 'Previously described.' }));
    const s = await arrivalCheck({
      affects: () => `Here are the results.\n${JSON.stringify([description, { affected: [] }])}`,
    }, [FA, TS, IM, MODEL, ...archive]);
    await s.arrive(draft);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.recs.d1.filter((r) => r.summary)).toHaveLength(101);
    s.record(draft).copies = [{ name: draft.name, folder: 'second', rel: draft.name }];
    await s.arrive();
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name]]);
    expect(s.rechecked()).toEqual([]);
    expect(s.describeCalls).toEqual([]);
  });

  const failures = ['invalid ID', 'cut off', 'JSON preface', 'prose brace', 'array preface', 'invalid first row'];
  it.each(failures)('retries only impact after %s', async (failure) => {
    const s = await arrivalCheck({
      checklist: () => ({ broad: [TWELVE.broad[7]], product: [], sector: [] }),
      affects: (c) => {
        if (!c.files.length) return { affected: [impact] };
        if (failure === 'invalid ID') return [description, { affected: [`i_unknown ${draft.docId}`] }];
        const prefaces: Record<string, string> = {
          'JSON preface': 'I considered {"option":"a"} and rejected it.\n',
          'prose brace': 'Fields start with { in JSON.\n',
          'array preface': 'I considered [{"affected":[]}] and rejected it.\n',
        };
        const preface = prefaces[failure] ?? '';
        const invalidFirstRow = failure === 'invalid first row' ? '"unusable description",' : '';
        const start = failure === 'cut off' ? '{"results":[' : '[';
        return `${preface}${start}${invalidFirstRow}${JSON.stringify(description)},{"affected":[`;
      },
    });
    await s.arrive(draft);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name], []]);
    expect(s.affectCalls[1].prompt).toContain(description.summary);
    expect(s.rechecked()).toEqual([point8]);
    expect(s.describeCalls).toEqual([]);
  });

  it.each(['"i_01HZ', ''])('keeps complete impact pairs before a cut at %j', async (last) => {
    const pairs = JSON.stringify([impact, `i9 ${draft.docId}`]).slice(0, -1);
    const s = await arrivalCheck({
      affects: (c) => {
        if (c.files.length) throw cutOff('cut off', `[${JSON.stringify(description)},{"affected":${pairs},${last}`);
        return { affected: [] };
      },
    });
    await s.arrive(draft);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.rechecked()).toEqual([point8, 'Point 9 of the finance documents is in order']);
  });

  it.each(['unseen ID', 'open impact object'])('retries impact after %s and keeps the description', async (failure) => {
    const s = await arrivalCheck({ affects: (call) => {
      if (!call.files.length) return { affected: [impact] };
      if (failure === 'open impact object') return `[${JSON.stringify(description)},{"affected":[]`;
      return { results: [description, { affected: [], reason: `References doc_${'f'.repeat(24)}` }] };
    } });
    await s.arrive(draft);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('queues a missing description after the attached file was read', async () => {
    const s = await arrivalCheck({ affects: () => ({ results: [{ affected: [] }] }) });
    await s.arrive(draft);
    expect(s.record(draft).summary).toBe(`This is ${draft.name}.`);
    expect(s.affectCalls).toHaveLength(1);
    expect(s.describeCalls.map(sentNames)).toEqual([[draft.name]]);
  });

  it('uses the impact record when an invalid description also contains an impact field', async () => {
    const s = await arrivalCheck({
      affects: () => ({ results: [{ summary: 'Missing document ID', affected: [] }, { affected: [impact] }] }),
    });
    await s.arrive(draft);
    expect(s.rechecked()).toEqual([point8]);
    expect(s.affectCalls).toHaveLength(1);
  });

  const impactCases = ['alone', 'malformed description', 'invalid result', 'output cutoff', 'fenced cutoff'];
  it.each(impactCases)('keeps standalone impact after %s', async (shape) => {
    const s = await arrivalCheck({
      affects: (call) => {
        if (!call.files.length) return { affected: [] };
        const affected = [impact];
        const standalone = JSON.stringify({ affected });
        if (shape === 'output cutoff') throw cutOff('cut off', standalone);
        if (shape === 'fenced cutoff') throw cutOff('cut off', ['```json', standalone, '```'].join('\n'));
        if (shape === 'malformed description') return { results: { affected: false }, affected };
        if (shape === 'invalid result') return { results: [{ affected: false }], affected };
        return { affected };
      },
    });
    await s.arrive(draft);
    expect(s.rechecked()).toEqual([point8]);
    expect(s.affectCalls).toHaveLength(1);
    expect(s.record(draft).summary).toBe(`This is ${draft.name}.`);
  });

  const evidenceCases = [{ count: 4, refused: false }, { count: 9, refused: false }, { count: 9, refused: true }];
  it.each(evidenceCases)('reads decisive evidence among $count files, first refused = $refused', async (scenario) => {
    const { count, refused } = scenario;
    const older = Array.from({ length: 8 }, (_, n) => doc(10 + n, `Offtake Security Amendment ${n}.pdf`, {
      summary: 'Offtake termination security and cure rights.',
    }));
    const files = Array.from({ length: count - 1 }, (_, n) => doc(30 + n, `Record ${n}.pdf`, {
      summary: 'Closing correspondence.',
    }));
    const decisive = doc(50, 'Termination Notice.pdf', { summary: 'Material correspondence.' });
    const id = 'f_01HZX3K9Q4V7M2B5N8C1D60001';
    const s = await arrivalCheck({
      affects: () => ({ affected: [...files, decisive].map((file) => `${id} ${file.docId}`) }),
      verify: (call) => {
        const names = sentNames(call);
        if (refused && names.includes(files[0].name)) {
          throw Object.assign(new Error('too long'), { code: 'toolong' });
        }
        return { stands: !names.includes(decisive.name) };
      },
    }, older);
    await finding(s.repo, id, 'Offtake termination security and cure rights', {
      sources: [{ doc: older[0].name, loc: 'p. 3', docId: older[0].docId }],
    });
    s.recs.d1.push(...files, decisive);
    expect(val(await s.ai.firstPass('d1')).marked).toEqual([id]);
    expect(s.verifyCalls.flatMap(sentNames)).toContain(decisive.name);
  });

  it('reads a clean companion and the named evidence within the per-call file limit', async () => {
    const width = 4;
    const clean = doc(10, 'Offtake Agreement.pdf', { summary: 'Offtake termination and cure rights.' });
    const blackline = doc(20, 'Offtake Agreement (blackline).pdf', { summary: 'Proposed changes to cure rights.' });
    const files = [blackline, ...Array.from({ length: width - 1 }, (_, n) => doc(30 + n, `Closing notice ${n}.pdf`, {
      summary: 'Closing correspondence.',
    }))];
    const id = 'f_01HZX3K9Q4V7M2B5N8C1D60001';
    const s = await arrivalCheck({ width, affects: () => ({ affected: files.map((file) => `${id} ${file.docId}`) }) },
      [clean]);
    await finding(s.repo, id, 'Offtake termination and cure rights', {
      sources: [{ doc: clean.name, loc: 'p. 3', docId: clean.docId }],
    });
    await s.arrive(...files);
    const batches = s.verifyCalls.map(sentNames);
    expect(batches.flat()).toEqual(expect.arrayContaining(files.map((file) => file.name)));
    expect(batches.find((names) => names.includes(blackline.name))).toContain(clean.name);
    expect(Math.max(...batches.map((names) => names.length))).toBeLessThanOrEqual(width);
  });

  it('splits an oversized metadata retry and reuses the saved descriptions', async () => {
    const second = doc(62, 'Transition Agreement.pdf');
    const transition = { ...description, docId: second.docId, summary: 'The transition takes two months.' };
    const s = await arrivalCheck({
      checklist: () => ({ broad: [TWELVE.broad[7]], product: [], sector: [] }),
      affects: (call) => {
        if (call.files.length) return { results: [description, transition] };
        const docs = affectsShown(call).docs;
        if (docs.length > 1) throw Object.assign(new Error('too long'), { code: 'toolong' });
        return { affected: call.prompt.includes(description.summary) ? [impact] : [] };
      },
    });
    await s.arrive(draft, second);
    const metadata = s.affectCalls.filter((call) => !call.files.length);
    expect(metadata.map((call) => affectsShown(call).docs))
      .toEqual([[draft.docId, second.docId], [draft.docId], [second.docId]]);
    expect(metadata[1].prompt).toContain(description.summary);
    expect(metadata[2].prompt).toContain(transition.summary);
    expect(s.affectCalls.flatMap(sentNames)).toEqual([draft.name, second.name]);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('keeps saved descriptions when a metadata retry splits the checklist targets', async () => {
    const checklist = () => ({ broad: TWELVE.broad.slice(7, 9), product: [], sector: [] });
    const s = await arrivalCheck({ checklist, affects: (call) => {
      if (call.files.length) return { results: [description] };
      const items = affectsShown(call).items;
      if (items.length > 1) throw Object.assign(new Error('too long'), { code: 'toolong' });
      return { affected: items.includes('i8') && call.prompt.includes(description.summary) ? [impact] : [] };
    } });
    await s.arrive(draft);
    const metadata = s.affectCalls.filter((call) => !call.files.length);
    expect(metadata.map((call) => affectsShown(call).items)).toEqual([['i8', 'i9'], ['i8'], ['i9']]);
    expect(metadata.every((call) => call.prompt.includes(description.summary))).toBe(true);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('uses a description saved between unsuccessful impact passes for matching', async () => {
    const file = doc(62, 'Revised Offtake Agreement.pdf');
    const text = 'Borrower delivers investment-grade hedging confirmation.';
    const checklist = () => ({ broad: [{ id: 'i8', text }], product: [], sector: [] });
    const shared = new Mem();
    shared.append('checks-other-d1.jsonl', `${JSON.stringify({ v: 1, at: clock(), pc: 'other', claim: {
      pc: 'other', keys: [`describe:${file.docId}`], until: '2026-11-11T00:00:00.000Z',
    } })}\n`);
    const s = await arrivalCheck({ checklist, shared, installId: 'local', affects: () => ({}) });
    await s.arrive(file);
    expect(s.rechecked()).toEqual([]);
    expect(s.record(file).summary).toBeUndefined();
    s.docs.describe!('d1', file.docId, { summary: 'A hedging confirmation is mandatory.', keywords: [] });
    await s.arrive();
    expect(s.rechecked()).toEqual([text]);
  });

  it('uses the normal retries when the metadata reply omits impact', async () => {
    let metadataCalls = 0;
    const s = await arrivalCheck({ affects: (call) => {
      if (call.files.length) return [description];
      return ++metadataCalls === 1 ? {} : { affected: [impact] };
    } });
    await s.arrive(draft);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name], [], []]);
    expect(s.affectCalls.at(-1)?.prompt).toContain(description.summary);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('screens an earlier draft by metadata and describes the latest draft', async () => {
    const older = doc(61, 'Merger Agreement v3.docx');
    const s = await arrivalCheck({
      affects: () => [description, { ...description, docId: older.docId }, { affected: [impact] }],
    });
    await s.arrive(older, draft);
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name]]);
    expect(s.affectCalls[0].prompt).toContain(older.name);
    expect(s.record(older).summary).toBeUndefined();
    expect(s.record(draft)).toMatchObject(description);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('reuses the saved description in later checklist chunks', async () => {
    const s = await arrivalCheck({ affects: (c) => {
      const result = { affected: c.prompt.includes('\ni12: ') ? [`i12 ${draft.docId}`] : [] };
      return c.files.length ? [description, result] : result;
    } });
    Object.assign(s.svc, { outputLimit: () => 85 });
    await s.arrive(draft);
    expect(s.affectCalls.length).toBeGreaterThan(1);
    expect(s.affectCalls.flatMap(sentNames)).toEqual([draft.name]);
    expect(s.affectCalls.at(-1)?.prompt).toContain(description.summary);
    expect(s.rechecked()).toEqual(['Point 12 of the finance documents is in order']);
  });

  it('keeps valid impact when a description names an unseen document', async () => {
    const unseen = doc(500, 'Agreement in another deal.pdf').docId;
    const s = await arrivalCheck({
      affects: () => [{ ...description, summary: `This replaces ${unseen}.` }, { affected: [impact] }],
    });
    await s.arrive(draft);
    expect(s.record(draft).summary ?? '').not.toContain(unseen);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('accepts a description that names a checklist ID shown in the prompt', async () => {
    const id = `i_${'8'.repeat(24)}`;
    const named = { ...description, summary: `This sets the conditions for ${id}.` };
    const s = await arrivalCheck({
      checklist: () => ({ broad: [{ id, text: point8 }], product: [], sector: [] }),
      affects: () => [named, { affected: [`${id} ${draft.docId}`] }],
    });
    await s.arrive(draft);
    expect(s.record(draft)).toMatchObject(named);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('keeps the search terms in a usable description', async () => {
    const keywords = Array.from({ length: 31 }, (_, i) => `closing condition ${i + 1}`);
    const s = await arrivalCheck({ affects: () => [{ ...description, keywords }, { affected: [] }] });
    await s.arrive(draft);
    expect(s.record(draft).keywords).toEqual(keywords);
  });

  it('retries a refused attachment with fewer checklist items before falling back to metadata', async () => {
    const s = await arrivalCheck({
      checklist: () => ({ broad: TWELVE.broad.slice(7, 9), product: [], sector: [] }),
      affects: (c) => {
        const eighth = c.prompt.includes('\ni8: ');
        const ninth = c.prompt.includes('\ni9: ');
        if (c.files.length && eighth && ninth) throw Object.assign(new Error('too long'), { code: 'toolong' });
        const result = { affected: eighth ? [impact] : [] };
        return c.files.length ? [description, result] : result;
      },
    });
    await s.arrive(draft);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name], [draft.name], []]);
    expect(s.affectCalls[2].prompt).toContain(description.summary);
    expect(s.rechecked()).toEqual([point8]);
  });

  it.each(['oversized', 'unavailable'])('screens a %s file by metadata and describes the other file', async (why) => {
    const refused = doc(61, 'Offtake agreement.pdf');
    const s = await arrivalCheck({ affects: (c) => {
      if (sentNames(c).includes(refused.name)) throw Object.assign(new Error('too long'), { code: 'toolong' });
      const result = { affected: [] };
      return c.files.length ? [description, result] : result;
    } });
    if (why === 'unavailable') {
      const wanted = s.docs.wanted;
      s.docs.wanted = (dealId, ids) => wanted(dealId, ids.filter((id) => id !== refused.docId));
    }
    await s.arrive(refused, draft);
    const metadata = s.affectCalls.filter((c) => !sentNames(c).includes(refused.name));
    expect(metadata.some((c) => c.prompt.includes(refused.name))).toBe(true);
    expect(s.record(refused).summary).toBeUndefined();
    expect(s.record(draft)).toMatchObject(description);
  });

  it('screens an arrival whose description another PC has claimed', async () => {
    const shared = new Mem();
    const s = await arrivalCheck({ shared, installId: 'local', affects: () => ({ affected: [] }) });
    shared.append('checks-other-d1.jsonl', `${JSON.stringify({ v: 1, at: clock(), pc: 'other', claim: {
      pc: 'other', keys: [`describe:${draft.docId}`], until: '2026-11-11T00:00:00.000Z',
    } })}\n`);
    await s.arrive(draft);
    expect(s.affectCalls.map(sentNames)).toEqual([[]]);
    expect(s.affectCalls[0].prompt).toContain(draft.name);
    expect(s.record(draft).summary).toBeUndefined();
    expect(s.describeCalls).toEqual([]);
  });

  it.each(['', '}', '}]}'])('keeps the complete description before an unfinished entry %j', async (partial) => {
    const second = doc(61, 'Transition agreement.pdf');
    const s = await arrivalCheck({ affects: (c) => c.files.length
      ? `[${JSON.stringify(description)},{"docId":"${second.docId}","summary":"Cut off ${partial}`
      : { affected: [] },
    });
    await s.arrive(draft, second);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.record(second).summary).toBe(`This is ${second.name}.`);
    expect(s.describeCalls.map(sentNames)).toEqual([[second.name]]);
  });

  it('keeps complete impact and skips invalid entries when descriptions come last and cut off', async () => {
    const second = doc(61, 'Transition agreement.pdf');
    const s = await arrivalCheck({ affects: (c) => c.files.length
      ? `[{"affected":["${impact}"]},null,${JSON.stringify(description)},`
        + `{"docId":"${second.docId}","summary":"Cut off`
      : { affected: [] } });
    await s.arrive(draft, second);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.record(second).summary ?? '').not.toContain('Cut off');
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name, second.name]]);
    expect(s.rechecked()).toEqual([point8]);
  });

  const results = {
    'scalar impact': `[{"affected":${JSON.stringify(impact)}},${JSON.stringify(description)}, {`,
    'nested field': `[{"docId":"${draft.docId}","affected":[]},{"affected":[${JSON.stringify(impact)}]}`,
    'unrelated array': `{"results":[{"affected":[${JSON.stringify(impact)}]}],"discarded":[{"affected":[]}`,
    'preceding field': `{"note":"Screening results","results":[${JSON.stringify(description)},`
      + `{"affected":[${JSON.stringify(impact)}]},{"docId":"unfinished`,
  };
  it.each(Object.entries(results))('uses only the intended result after %s', async (_shape, reply) => {
    const s = await arrivalCheck({ affects: (c) => c.files.length ? reply : { affected: [] } });
    await s.arrive(draft);
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name]]);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('keeps both results when the repair reply cuts off after them', async () => {
    const raw = 'The draft could change the closing conditions.';
    const repaired = JSON.stringify([description, { affected: [impact] }]).slice(0, -1);
    const s = await arrivalCheck({
      affects: (c) => c.files.length ? raw : { affected: [] },
      fix: (c) => c.prompt.includes(raw) ? repaired : {},
    });
    await s.arrive(draft);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name]]);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('leaves an arrival pending when its description cannot be saved', async () => {
    const s = await arrivalCheck({ affects: () => [description, { affected: [] }] });
    const save = s.docs.describe!;
    let writes = 0;
    s.docs.describe = (...args) => {
      if (++writes === 1) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      save(...args);
    };
    s.recs.d1.push(draft);
    expect((await s.ai.firstPass('d1')).ok).toBe(false);
    await s.arrive();
    expect(writes).toBe(2);
    expect(s.record(draft)).toMatchObject(description);
  });

  it.each([false, true])('accepts a single impact pair with descriptions enabled = %s', async (describes) => {
    const s = await arrivalCheck({
      describes, affects: (c) => c.files.length ? [{ affected: impact }] : { affected: impact },
    });
    await s.arrive(draft);
    expect(s.affectCalls).toHaveLength(1);
    expect(s.rechecked()).toEqual([point8]);
  });
});
