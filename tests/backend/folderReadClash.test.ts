// @vitest-environment node
/** A folder read in a deal whose data room has a folder that reads like the attached folder (#1678). */
import { describe, it, expect } from 'vitest';
import type { DocRecord } from '../../src/backend/documents';
import { ATTACHED, attachedRoomFor } from '../../src/backend/roomPath';
import { ask, doc, listed, setup } from './folderReadKit';

describe('the attached folder beside a data-room folder named Attachments, in a folder read (#1678)', () => {
  const IN_APP = 'Attachments (in the app)';
  const side = () => doc('d1/office/doc_side.pdf', { folder: ATTACHED, name: 'Side letter.pdf' });
  const other = () => doc('d2/office/doc_other.pdf', { folder: ATTACHED, name: 'Other.pdf' });
  /** deal d1 has a data-room folder Attachments, deal d2 has none; each has a file attached in the app */
  const deals = () => ({ d1: [side(), doc('Attachments/Cover.pdf')], d2: [other(), doc('Finance/Report.pdf')] });
  const readTwo = async (named: string, dealIds = ['d1', 'd2'], faulty = false) => {
    const byDeal: Record<string, DocRecord[]> = deals();
    const all = Object.values(byDeal).flat();
    const reply = (_c: unknown, k: number) =>
      (k === 1 ? { tool: 'folder', folder: named } : { text: 'ok', sources: [] });
    // `faulty`: the data room cannot be read just as the folder is looked for (not elsewhere in the answer)
    let seen: ReturnType<NonNullable<typeof s.ai.research>> | undefined;
    const records = (d: string) => {
      if (faulty && new Error().stack?.includes('folderList')) {
        seen = s.ai.research!('run-1');
        throw new Error('the data room could not be read');
      }
      return byDeal[d] ?? [];
    };
    const bytes = () => new Uint8Array();
    const wanted = async (_d: string, ids: string[]) =>
      all.filter((r) => ids.includes(r.docId)).map((r) => ({ docId: r.docId, name: r.name, read: bytes }));
    const s = setup([], reply, { docs: { attachedRoom: (d) => attachedRoomFor(byDeal[d] ?? []), records, wanted } });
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
    const { read } = await readTwo('@attachments');
    expect(read.sort()).toEqual(['@attachments/d1/office/Side letter.pdf', '@attachments/d2/office/Other.pdf']);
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

  it('names each folder the marker form matched in two deals, each by its own name', async () => {
    const { steps, read } = await readTwo('@attachments/d1/office');
    expect(read).toContain('@attachments/d1/office/Side letter.pdf');
    expect(steps).toContain(`Listed the documents in “${IN_APP}; Attachments” by priority`);
    expect(steps.join('\n')).not.toMatch(/@attachments/);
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
