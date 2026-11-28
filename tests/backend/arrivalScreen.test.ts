// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { DocRecord } from '../../src/backend/documents';
import { clock, deal, doc, itemsIn, listedIds, Mem, OK, sentNames, setup, val } from './reviewKit';
import { paths as room } from './fixtures/relecloudRoom';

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

  it('stores the 101st description with no impact and reuses it when a copy appears', async () => {
    const archive = Array.from({ length: 96 }, (_, index) =>
      doc(100 + index, `Archive ${index}.pdf`, { summary: 'Previously described.' }));
    const s = await arrivalCheck({ affects: () => ({ descriptions: [description], affected: [] }) },
      [FA, TS, IM, MODEL, ...archive]);
    await s.arrive(draft);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.recs.d1.filter((r) => r.summary)).toHaveLength(101);
    s.record(draft).copies = [{ name: draft.name, folder: 'second', rel: draft.name }];
    await s.arrive();
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name]]);
    expect(s.rechecked()).toEqual([]);
    expect(s.describeCalls).toEqual([]);
  });

  it.each(['invalid ID', 'cut off', 'JSON preface', 'prose brace'])('retries only impact after %s', async (failure) => {
    const s = await arrivalCheck({
      checklist: () => ({ broad: [TWELVE.broad[7]], product: [], sector: [] }),
      affects: (c) => {
        if (!c.files.length) return { affected: [impact] };
        if (failure === 'invalid ID') return { descriptions: [description], affected: [`i_unknown ${draft.docId}`] };
        const prefaces: Record<string, string> = {
          'JSON preface': 'I considered {"option":"a"} and rejected it.\n',
          'prose brace': 'Fields start with { in JSON.\n',
        };
        const preface = prefaces[failure] ?? '';
        return `${preface}{"descriptions":${JSON.stringify([description])},"affected":[`;
      },
    });
    await s.arrive(draft);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name], []]);
    expect(s.affectCalls[1].prompt).toContain(description.summary);
    expect(s.rechecked()).toEqual([point8]);
    expect(s.describeCalls).toEqual([]);
  });

  it('uses the normal retries when the metadata reply omits impact', async () => {
    let metadataCalls = 0;
    const s = await arrivalCheck({ affects: (call) => {
      if (call.files.length) return { descriptions: [description] };
      return ++metadataCalls === 1 ? {} : { affected: [impact] };
    } });
    await s.arrive(draft);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name], [], []]);
    expect(s.affectCalls.at(-1)?.prompt).toContain(description.summary);
    expect(s.rechecked()).toEqual([point8]);
  });

  it.each([
    '02_Site_Lease_Parcel_7.pdf', 'Executed Site Leases/Parcel 7.pdf', 'Site Lease (Executed).pdf',
    'Site Lease v2 (Executed).pdf', 'Ground lease (form).pdf', 'Site Lease Agreements/Parcel 5.pdf',
    'Form of Ground Lease.pdf', 'Ground Lease (final, signed).pdf', 'Site Lease Agreements/Lease Agreement No. 2.pdf',
    'Contracts/Site Lease Agreement No. 2.pdf', 'Contracts/Site Lease Agreement — No. 2.pdf',
  ])(
    'uses valid impact while deferring drafts and leases in %s', async (path) => {
      const older = doc(61, 'Merger Agreement v3.docx');
      const lease = doc(62, path.split('/').at(-1)!, { rel: path });
      const s = await arrivalCheck({ affects: () => ({
        descriptions: [older, lease].map((file) => ({ ...description, docId: file.docId })),
        affected: [impact],
      }) });
      await s.arrive(older, draft, lease);
      expect(s.affectCalls.map(sentNames)).toEqual([[draft.name]]);
      for (const file of [older, lease]) {
        expect(s.affectCalls[0].prompt).toContain(file.name);
        expect(s.record(file).summary).toBeUndefined();
      }
      expect(s.rechecked()).toEqual([point8]);
    });

  it('reuses the saved description in later checklist chunks', async () => {
    const s = await arrivalCheck({ affects: (c) => ({
      ...(c.files.length ? { descriptions: [description] } : {}),
      affected: c.prompt.includes('\ni12: ') ? [`i12 ${draft.docId}`] : [],
    }) });
    Object.assign(s.svc, { outputLimit: () => 85 });
    await s.arrive(draft);
    expect(s.affectCalls.length).toBeGreaterThan(1);
    expect(s.affectCalls.flatMap(sentNames)).toEqual([draft.name]);
    expect(s.affectCalls.at(-1)?.prompt).toContain(description.summary);
    expect(s.rechecked()).toEqual(['Point 12 of the finance documents is in order']);
  });

  it('screens all parcel leases in the VDR fixture by metadata', async () => {
    const leases = room.filter((path) => path.includes('/Solar Lease Agreement - Parcel '))
      .map((rel, index) => doc(200 + index, rel.split('/').at(-1)!, { rel }));
    const s = await arrivalCheck({ affects: () => ({ affected: [] }) });
    await s.arrive(...leases);
    expect(s.affectCalls.flatMap(sentNames)).toEqual([]);
    expect(new Set(s.affectCalls.flatMap(listedIds))).toEqual(new Set(leases.map((lease) => lease.docId)));
  });

  it.each([
    'Notice of Ground Lease Termination.pdf', 'Ground Lease Termination Notice.pdf', 'Construction loan redline.pdf',
  ])(
    'describes a standalone arrival named %s', async (name) => {
      const file = doc(61, name);
      const described = { ...description, docId: file.docId };
      const s = await arrivalCheck({ affects: () => ({ descriptions: [described], affected: [] }) });
      await s.arrive(file);
      expect(s.affectCalls.map(sentNames)).toEqual([[name]]);
      expect(s.record(file)).toMatchObject(described);
    });

  it('keeps valid impact when a description names an unseen document', async () => {
    const unseen = doc(500, 'Agreement in another deal.pdf').docId;
    const s = await arrivalCheck({ affects: () => ({
      descriptions: [{ ...description, summary: `This replaces ${unseen}.` }], affected: [impact],
    }) });
    await s.arrive(draft);
    expect(s.record(draft).summary ?? '').not.toContain(unseen);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('accepts a description that names a checklist ID shown in the prompt', async () => {
    const id = `i_${'8'.repeat(24)}`;
    const named = { ...description, summary: `This sets the conditions for ${id}.` };
    const s = await arrivalCheck({
      checklist: () => ({ broad: [{ id, text: point8 }], product: [], sector: [] }),
      affects: () => ({ descriptions: [named], affected: [`${id} ${draft.docId}`] }),
    });
    await s.arrive(draft);
    expect(s.record(draft)).toMatchObject(named);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('keeps the search terms in a usable description', async () => {
    const keywords = Array.from({ length: 31 }, (_, i) => `closing condition ${i + 1}`);
    const s = await arrivalCheck({ affects: () => ({ descriptions: [{ ...description, keywords }], affected: [] }) });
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
        return { descriptions: c.files.length ? [description] : [], affected: eighth ? [impact] : [] };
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
      return { descriptions: c.files.length ? [description] : [], affected: [] };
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
      ? `{"descriptions":[${JSON.stringify(description)},{"docId":"${second.docId}","summary":"Cut off ${partial}`
      : { affected: [] },
    });
    await s.arrive(draft, second);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.record(second).summary).toBeUndefined();
  });

  it('keeps complete impact and skips invalid entries when descriptions come last and cut off', async () => {
    const second = doc(61, 'Transition agreement.pdf');
    const s = await arrivalCheck({ affects: (c) => c.files.length
      ? `{"affected":["${impact}"],"descriptions":[null,${JSON.stringify(description)},`
        + `{"docId":"${second.docId}","summary":"Cut off`
      : { affected: [] } });
    await s.arrive(draft, second);
    expect(s.record(draft)).toMatchObject(description);
    expect(s.record(second).summary ?? '').not.toContain('Cut off');
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name, second.name]]);
    expect(s.rechecked()).toEqual([point8]);
  });

  it.each(['scalar impact', 'nested field'])('uses only the complete top-level result after %s', async (shape) => {
    const reply = shape === 'scalar impact'
      ? `{"affected":${JSON.stringify(impact)},"descriptions":[${JSON.stringify(description)}, {`
      : `{"descriptions":[{"affected":[]}],"affected":[${JSON.stringify(impact)}]`;
    const s = await arrivalCheck({ affects: (c) => c.files.length ? reply : { affected: [] } });
    await s.arrive(draft);
    expect(s.affectCalls.map(sentNames)).toEqual([[draft.name]]);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('keeps both results when the repair reply cuts off after them', async () => {
    const raw = 'The draft could change the closing conditions.';
    const repaired = JSON.stringify({ descriptions: [description], affected: [impact] }).slice(0, -1);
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
    const s = await arrivalCheck({ affects: () => ({ descriptions: [description], affected: [] }) });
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
    const s = await arrivalCheck({ describes, affects: () => ({ affected: impact }) });
    await s.arrive(draft);
    expect(s.affectCalls).toHaveLength(1);
    expect(s.rechecked()).toEqual([point8]);
  });

  it('describes a site lease when a checklist item reads it', async () => {
    let checklist = TWELVE;
    const lease = doc(60, 'Site lease for Parcel 7.pdf');
    const s = await arrivalCheck({
      checklist: () => checklist, affects: () => ({ affected: [] }),
      pickFor: (c) => ({ read: { i13: listedIds(c).filter((id) => id === lease.docId) } }),
    });
    await s.arrive(lease);
    expect(s.record(lease).summary).toBeUndefined();
    checklist = { ...TWELVE, broad: [...TWELVE.broad, { id: 'i13', text: 'Point 13 of the site lease is in order' }] };
    await s.arrive();
    expect(s.calls.flatMap(sentNames)).toContain(lease.name);
    expect(s.record(lease).summary).toBe(`This is ${lease.name}.`);
  });
});
