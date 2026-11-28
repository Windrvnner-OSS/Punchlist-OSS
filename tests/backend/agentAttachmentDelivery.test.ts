// @vitest-environment node
import { describe, it, expect } from 'vitest';
import type { DocRecord } from '../../src/backend/documents';
import { fromStoreName } from '../../src/backend/storeKeeper';
import { ask, attachments, doc, names, NO_HELP, retry, sentNames, setupIn } from './agentDocumentFixture';

describe('first-turn attachments use the same batches as the read tool (#1213)', () => {
  const first = [
    'Term Sheet.pdf', 'Land Lease.pdf', 'Side Letter.pdf', 'Board Minutes.pdf',
    'Power Purchase Agreement.pdf', 'Environmental Permit.pdf', 'Grid Connection Agreement.pdf',
  ].map((name, index) => doc(index + 1, name));

  it('names the blackline for another read before listing it as opened or allowing citations', async () => {
    const clean = doc(8, 'Credit Agreement.pdf');
    const blackline = doc(9, 'Credit Agreement (blackline).pdf');
    const blacklinePath = `vdr/${blackline.name}`;
    const s = setupIn([...first, clean, blackline], [
      { tool: 'read', docs: [blacklinePath] },
      { text: 'The ratio changed. [1] The draft sets it at 1.20x. [2]',
        sources: [{ doc: blackline.docId, page: 3 }, { doc: clean.docId, page: 4 }] },
    ]);
    const result = await s.ai.answer({ ...ask('Summarize.'), attachments: attachments([...first, blackline]),
      runId: 'read-boundary' });
    expect(sentNames(s.turns[0])).toEqual(first.map(({ name }) => name).sort());
    expect(s.turns[0].prompt).toContain(blacklinePath);
    expect(names(s.turns[0])).not.toContain(blackline.name);
    expect(names(s.turns[0])).not.toContain(clean.name);
    expect(sentNames(s.turns[1])).toEqual([blackline.name, clean.name]);
    expect(result).toMatchObject({ ok: true, value: {
      sources: [{ docId: blackline.docId, loc: 'p. 3', reading: true }, { docId: clean.docId, loc: 'p. 4' }],
      research: { read: { docs: 9, of: 9 } },
    } });
  });

  it('uses the deal-qualified id to defer a file on Home when a deal has the same path', async () => {
    const own = 'me_00112233aabbccdd';
    const credit = doc(10, 'Credit Agreement.pdf');
    const room = [...first, doc(9, 'Technical Due Diligence.pdf'), credit];
    const handle = `${own}/${credit.docId}`;
    const s = setupIn(room, [
      { tool: 'read', docs: [retry(credit, own)] },
      { text: 'The facility is secured. [1]', sources: [{ doc: handle, page: 2 }] },
    ], Infinity, NO_HELP, { d1: [doc(11, credit.name)] });
    const result = await s.ai.answer({ message: 'Summarize.', history: [], model: 'standard',
      dealIds: ['d1'], files: own, attachments: attachments(room) });
    expect(s.turns[0].prompt).toContain(`${retry(credit, own)} (vdr/${credit.name})`);
    expect(sentNames(s.turns[0])).toEqual(room.slice(0, 8).map(({ name }) => name).sort());
    expect(sentNames(s.turns[1])).toEqual([credit.name]);
    expect(result).toMatchObject({ ok: true, value: {
      sources: [{ docId: credit.docId, dealId: own, loc: 'p. 2' }],
    } });
  });

  it.each([undefined, 'native'] as const)('retries the selected file when two attachments share a path (%s)',
    async (mode) => {
      const name = 'Credit Agreement.pdf';
      const copy = (n: number): DocRecord => {
        const rec = doc(n, name);
        return { ...rec, folder: '@attachments', rel: `d1/pc-one/${rec.docId}.pdf` };
      };
      const other = copy(10);
      const selected = copy(11);
      const requested = [...first, doc(9, 'Technical Due Diligence.pdf'), selected];
      const s = setupIn([other, ...requested], [
        { tool: 'read', docs: [retry(selected)] },
        { text: 'The facility is secured. [1]', sources: [{ doc: selected.docId, page: 2 }] },
      ], Infinity, NO_HELP, {}, [], mode);
      const result = await s.ai.answer({ ...ask('Summarize.'), attachments: attachments(requested) });
      expect(s.turns[0].prompt).toContain(`${retry(selected)} (@attachments/d1/pc-one/${name})`);
      expect(s.turns[1].files.map(({ name }) => fromStoreName(name)?.docId)).toEqual([selected.docId]);
      expect(result).toMatchObject({ ok: true, value: { sources: [{ docId: selected.docId, loc: 'p. 2' }] } });
    });

  it('names an unavailable clean draft and counts the files actually sent', async () => {
    const clean = doc(8, 'Credit Agreement.pdf');
    const blackline = doc(9, 'Credit Agreement (blackline).pdf');
    const s = setupIn([clean, blackline, first[0]], [
      { tool: 'read', docs: [blackline.name, first[0].name] },
      { text: 'The facility is secured. [1]', sources: [{ doc: blackline.docId, page: 2 }] },
      { text: 'The term sheet sets the terms. [1]', sources: [{ doc: first[0].docId, page: 1 }] },
    ], Infinity, NO_HELP, {}, [clean.docId]);
    const result = await s.ai.answer({ ...ask('Summarize.'), runId: 'unavailable-draft' });
    expect(sentNames(s.turns[1])).toEqual([first[0].name]);
    expect(s.turns[1].prompt).toContain(`These files could not be attached.\n- ${retry(clean)} (vdr/${clean.name})`);
    expect(s.turns[1].prompt).toContain(`- ${retry(blackline)} (vdr/${blackline.name})`);
    expect(names(s.turns[1])).not.toContain(clean.name);
    expect(result).toMatchObject({ ok: true, value: {
      sources: [{ docId: first[0].docId, loc: 'p. 1' }], research: { read: { docs: 1, of: 3 } },
    } });
    if (result.ok) expect(result.value.research?.steps.filter(({ kind }) => kind === 'read'))
      .toEqual([expect.objectContaining({ text: `Reviewed ${first[0].name}` })]);
  });

  it('reads a blackline after the kept conversation has received its clean draft', async () => {
    const clean = doc(8, 'Credit Agreement.pdf');
    const blackline = doc(9, 'Credit Agreement (blackline).pdf');
    const unavailable: string[] = [];
    const s = setupIn([clean, blackline], [
      { tool: 'read', docs: [clean.name] },
      { toJSON() {
        unavailable.push(clean.docId);
        return { tool: 'read', docs: [blackline.name] };
      } },
      { text: 'The ratio changed. [1]', sources: [{ doc: blackline.docId, page: 2 }] },
    ], Infinity, NO_HELP, {}, unavailable, 'native');
    const result = await s.ai.answer(ask('Summarize.'));
    expect(sentNames(s.turns[1])).toEqual([clean.name]);
    expect(sentNames(s.turns[2])).toEqual([blackline.name]);
    expect(result).toMatchObject({ ok: true, value: {
      sources: [{ docId: blackline.docId, loc: 'p. 2', reading: true }], research: { read: { docs: 2, of: 2 } },
    } });
  });
});
