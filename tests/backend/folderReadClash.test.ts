// @vitest-environment node
/** Folder reads when a data room has a folder with a name like Attachments (#1678). */
import { describe, it, expect } from 'vitest';
import type { DocRecord } from '../../src/backend/documents';
import { ATTACHED, attachedRoomFor } from '../../src/backend/roomPath';
import { ask, doc, listed, setup } from './folderReadKit';

describe('the attached folder beside a data-room folder named Attachments, in a folder read (#1678)', () => {
  const IN_APP = 'Attachments (in the app)';
  const side = () => doc('d1/office/doc_side.pdf', { folder: ATTACHED, name: 'Side letter.pdf' });
  const other = () => doc('d2/office/doc_other.pdf', { folder: ATTACHED, name: 'Other.pdf' });
  const index = () => doc('Index.pdf', { folder: `D:/Rooms/${IN_APP}` });
  /** each deal has an attached file, and d1's data-room folder is named Attachments by default */
  const deals = (folder = 'Attachments'): Record<string, DocRecord[]> => ({
    d1: [side(), doc(`${folder}/Cover.pdf`)],
    d2: [other(), doc('Finance/Report.pdf')],
  });
  const docsFor = (byDeal: Record<string, DocRecord[]>) => {
    const records = (dealId: string) => byDeal[dealId] ?? [];
    const wanted = async (dealId: string, ids: string[]) => records(dealId)
      .filter((rec) => ids.includes(rec.docId))
      .map((rec) => ({ docId: rec.docId, name: rec.name, read: () => new Uint8Array() }));
    return { records, wanted, attachedRoom: (dealId: string) => attachedRoomFor(records(dealId)) };
  };
  const readTwo = async (named: string | string[], dealIds = ['d1', 'd2'], faulty = false, byDeal = deals()) => {
    const docs = docsFor(byDeal);
    const names = typeof named === 'string' ? [named] : named;
    const reply = (_c: unknown, k: number) => {
      const folder = names[k - 1];
      return folder ? { tool: 'folder', folder } : { text: 'ok', sources: [] };
    };
    // `faulty`: the data room cannot be read just as the folder is looked for (not elsewhere in the answer)
    let seen: ReturnType<NonNullable<typeof s.ai.research>> | undefined;
    const records = (d: string) => {
      if (faulty && new Error().stack?.includes('folderList')) {
        seen = s.ai.research!('run-1');
        throw new Error('the data room could not be read');
      }
      return docs.records(d);
    };
    const s = setup([], reply, { docs: { ...docs, records } });
    const message = 'Review the attachments folder';
    const asking = { dealIds, message, history: [], model: 'standard', runId: 'run-1' };
    const r = await s.ai.answer(asking);
    const got = faulty ? await seen! : r.ok ? { ok: true as const, value: r.value.research ?? null } : r;
    const steps = got.ok && got.value ? got.value.steps.map((x) => x.text) : [];
    const read = s.batches.flatMap((b) => listed(b).map((x) => x.path));
    return { s, steps, read };
  };

  it('reads the clashing deal\'s data room and the other deal\'s attached file, asked for Attachments', async () => {
    const { steps, read } = await readTwo('Attachments');
    expect(read).toContain('VDR/Attachments/Cover.pdf');
    expect(read).toContain('@attachments/d2/office/Other.pdf');
    expect(read).not.toContain('@attachments/d1/office/Side letter.pdf');
    expect(steps).toContain('Listed the documents in “Attachments” by priority');
  });

  it.each(['attachments', '1. Attachments', 'Attachments folder'])(
    'reads both folders when asked for Attachments beside %s',
    async (folder) => {
      const { read } = await readTwo('Attachments', ['d1'], false, deals(folder));
      expect(read.sort()).toEqual(['@attachments/d1/office/Side letter.pdf', `VDR/${folder}/Cover.pdf`]);
    },
  );

  it('reads the attached file when the broader name follows a numbered folder (#1678)', async () => {
    const names = ['1. Attachments', 'Attachments'];
    const { read } = await readTwo(names, ['d1'], false, deals('1. Attachments'));
    expect([...new Set(read)].sort()).toEqual([
      '@attachments/d1/office/Side letter.pdf', 'VDR/1. Attachments/Cover.pdf',
    ]);
  });

  it('reads only the attached file of the deal with the clash when asked for its in-app name', async () => {
    const { steps, read } = await readTwo(IN_APP);
    expect(read).toEqual(['@attachments/d1/office/Side letter.pdf']);
    expect(steps).toContain(`Listed the documents in “${IN_APP}” by priority`);
  });

  it('reads the attached file for the marker form and names the folder matched, never the marker', async () => {
    const { steps, read } = await readTwo('@attachments/d1/office', ['d1']);
    expect(read).toEqual(['@attachments/d1/office/Side letter.pdf']);
    expect(steps).toContain(`Listed the documents in “${IN_APP}” by priority`);
    expect(steps.join('\n')).not.toMatch(/@attachments|d1|office/);
  });

  it('reads only the attached files of both deals for the bare marker, not the data-room folder', async () => {
    const byDeal = deals();
    byDeal.d2.push(doc('attachments/Cover.pdf'));
    const { read } = await readTwo('@attachments', ['d1', 'd2'], false, byDeal);
    expect(read.sort()).toEqual(['@attachments/d1/office/Side letter.pdf', '@attachments/d2/office/Other.pdf']);
  });

  it('reads attached files and a real folder named with the bare marker (#1694)', async () => {
    const byDeal = deals();
    byDeal.d2.push(doc('@attachments/Legal/Register.pdf'));
    const { read } = await readTwo('@attachments', ['d1', 'd2'], false, byDeal);
    expect(read.sort()).toEqual([
      '@attachments/d1/office/Side letter.pdf',
      '@attachments/d2/office/Other.pdf',
      'VDR/@attachments/Legal/Register.pdf',
    ]);
  });

  it('lists the attached folder again for its marker after a data-room folder of that name', async () => {
    const byDeal: Record<string, DocRecord[]> = { d1: [side(), doc('Attachments/Cover.pdf')] };
    const folders = ['Attachments', '@attachments'];
    const reply = (_c: unknown, k: number) =>
      (k <= 2 ? { tool: 'folder', folder: folders[k - 1] } : { text: 'ok', sources: [] });
    const bytes = () => new Uint8Array();
    const wanted = async (_d: string, ids: string[]) =>
      byDeal.d1.filter((r) => ids.includes(r.docId)).map((r) => ({ docId: r.docId, name: r.name, read: bytes }));
    const docs = {
      attachedRoom: (d: string) => attachedRoomFor(byDeal[d] ?? []),
      records: (d: string) => byDeal[d] ?? [],
      wanted,
    };
    const s = setup([], reply, { docs });
    await s.ai.answer(ask('Review the attachments folder'));
    const read = s.batches.flatMap((b) => listed(b).map((x) => x.path));
    expect(read).toContain('VDR/Attachments/Cover.pdf');
    expect(read).toContain('@attachments/d1/office/Side letter.pdf');
  });

  it.each(['@attachments/d1/office', '@attachments/d1/office/'])(
    'reads and names only the attached folder of the deal in %s (#1694)',
    async (path) => {
      const byDeal = deals();
      byDeal.d1.push(index());
      byDeal.d2.push(doc('@attachments/d1/office/Index.pdf'));
      const { steps, read } = await readTwo(path, ['d1', 'd2'], false, byDeal);
      const listings = steps.filter((step) => step.startsWith('Listed the documents'));
      expect({ read, listings }).toEqual({
        read: ['@attachments/d1/office/Side letter.pdf'],
        listings: [`Listed the documents in “${IN_APP}” by priority`],
      });
      expect(steps.join('\n')).not.toMatch(/@attachments/);
      const literal = await readTwo('VDR/@attachments/d1/office', ['d1', 'd2'], false, byDeal);
      expect(literal.read).toEqual(['VDR/@attachments/d1/office/Index.pdf']);
    },
  );

  it('reads only the named deal\'s attached file for a path with the deal and no install (#1694)', async () => {
    for (const said of ['@attachments/d1', '@attachments/d1/']) {
      const { read } = await readTwo(said);
      expect(read).toEqual(['@attachments/d1/office/Side letter.pdf']);
    }
  });

  it('does not read a deal\'s own data-room folder named with its scoped path (#1694)', async () => {
    const byDeal = deals();
    byDeal.d1.push(doc('@attachments/d1/office/Literal.pdf'));
    const { read } = await readTwo('@attachments/d1/office', ['d1', 'd2'], false, byDeal);
    expect(read).toEqual(['@attachments/d1/office/Side letter.pdf']);
  });

  it('reads the literal subfolder under the marker across deals (#1694)', async () => {
    const byDeal = deals();
    byDeal.d1.push(doc('@attachments/Legal/Register.pdf'));
    const { read } = await readTwo('@attachments/Legal', ['d1', 'd2'], false, byDeal);
    expect(read).toEqual(['VDR/@attachments/Legal/Register.pdf']);
  });

  it('keeps the two attachment paths distinct when both folders are displayed as Attachments (#1694)', async () => {
    const paths = ['@attachments/d1/office', '@attachments/d2/office'];
    const { s } = await readTwo(paths, ['d1', 'd2'], false, { d1: [side()], d2: [other()] });
    expect(s.batches.map((batch) => listed(batch).map(({ path }) => path))).toEqual([
      ['@attachments/d1/office/Side letter.pdf'],
      ['@attachments/d2/office/Other.pdf'],
    ]);
  });

  it('reads the data-room file when the display name follows the bare marker (#1694)', async () => {
    const byDeal = deals();
    byDeal.d1.push(index());
    const { read } = await readTwo(['@attachments', IN_APP], ['d1'], false, byDeal);
    expect([...new Set(read)].sort()).toEqual(['@attachments/d1/office/Side letter.pdf', `${IN_APP}/Index.pdf`]);
  });

  it('honors agreement by display name for the same scoped attached folder (#1694)', async () => {
    const byDeal = deals();
    byDeal.d1.push(doc('d1/office/Consent.pdf', { folder: ATTACHED }));
    const reply = (_c: unknown, k: number) => {
      if (k === 1) return { tool: 'folder', folder: '@attachments/d1/office', lookFor: 'terms' };
      if (k === 3) return { tool: 'folder', folder: IN_APP, lookFor: 'terms', all: true };
      return { text: 'ok', sources: [] };
    };
    const s = setup([], reply, { docs: docsFor(byDeal), folderDocs: 1 });
    const question = { dealIds: ['d1', 'd2'], history: [], model: 'standard', conversation: 'c1' };
    await s.ai.answer({ ...question, message: 'Review the attachments folder' });
    expect(s.batches).toHaveLength(0);
    await s.ai.answer({ ...question, message: 'Yes, read all of them' });
    const read = s.batches.flatMap((batch) => listed(batch).map(({ path }) => path));
    expect(read.sort()).toEqual(['@attachments/d1/office/Consent.pdf', '@attachments/d1/office/Side letter.pdf']);
  });

  it('names the in-app folder, not the asked name, when the clash sits only in a copy of a document', async () => {
    const copy = { folder: 'D:/Rooms/Attachments', rel: 'Cover.pdf', name: 'Cover.pdf' };
    const cover = doc('Legal/Cover.pdf', { copies: [copy] });
    const reply = (_c: unknown, k: number) =>
      (k === 1 ? { tool: 'folder', folder: 'Attachments' } : { text: 'ok', sources: [] });
    const s = setup([side(), cover], reply);
    const r = await s.ai.answer(ask('Review the attachments folder'));
    const steps = r.ok ? r.value.research!.steps.map((x) => x.text) : [];
    expect(steps).toContain(`Listed the documents in “${IN_APP}” by priority`);
    expect(steps.join('\n')).not.toContain('“Attachments”');
  });

  it('uses the room name the documents service gives, as it counts every record of the deal', async () => {
    const reply = (_c: unknown, k: number) =>
      (k === 1 ? { tool: 'folder', folder: 'Attachments' } : { text: 'ok', sources: [] });
    const recs = [side(), doc('Legal/Cover.pdf')];
    const wanted = async () => recs.map((r) => ({ docId: r.docId, name: r.name, read: () => new Uint8Array() }));
    const docs = { records: () => recs, wanted, attachedRoom: () => IN_APP };
    const s = setup([], reply, { docs });
    const r = await s.ai.answer(ask('Review the attachments folder'));
    const steps = r.ok ? r.value.research!.steps.map((x) => x.text) : [];
    expect(steps).toContain(`Listed the documents in “${IN_APP}” by priority`);
  });

  it('shows no guessed name or marker in the step when the read throws', async () => {
    const { steps } = await readTwo('@attachments/d1/office', ['d1'], true);
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.join('\n')).not.toMatch(/@attachments|d1|office/);
    expect(steps.join('\n')).not.toContain('“Attachments”');
  });
});

/** a model's room at the default `limits.compactAt`, in characters (agent.ts `Answering`) */
