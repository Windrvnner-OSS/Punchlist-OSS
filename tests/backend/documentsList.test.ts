import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { ATTACHED } from '../../src/backend/roomPath';
import { FA, folder, keepLines, pc, pdf, put, room, val } from './docsKit';

const LISTING_KEYS = ['docId', 'folder', 'name'];

const indexed = async (root: string, vdr: string, o: Parameters<typeof pc>[3] = {}) => {
  const a = pc(root, 'office', undefined, o);
  val(await a.docs.index('d1', [folder(vdr)]));
  await a.docs.settled('d1');
  return a;
};

describe('list: every document of a deal still on it', () => {
  it('lists each indexed file once, in the folder the data room shows, with its pages', async () => {
    const { root, vdr } = room();
    const a = await indexed(root, vdr);
    const listed = val(await a.docs.list!('d1'));
    expect(listed.map((d) => d.name).sort()).toEqual([
      'Credit Agreement.pdf', 'Model v12.xlsx', 'Notes.docx', 'Shareholders Agreement.pdf', 'Energy Yield Report.pdf',
    ].sort());
    const credit = listed.find((d) => d.name === 'Credit Agreement.pdf')!;
    expect(credit.folder).toBe('vdr/01 Legal');
    expect(credit.pages).toBe(3);
    const shown = val(await a.docs.places('d1', credit.docId));
    expect(shown[0].folder).toBe(credit.folder);
  });

  it('lists a file attached in the app under a room folder, not an absolute path', async () => {
    const { root, vdr } = room();
    const a = await indexed(root, vdr);
    const attached = val(await a.docs.attach('d1', { name: 'Budget.pdf', bytes: pdf('budget') }));
    const mine = val(await a.docs.list!('d1')).find((d) => d.docId === attached.docId)!;
    expect(mine.name).toBe('Budget.pdf');
    expect(mine.folder).not.toBe(ATTACHED);
    // the marker leads the folder, then the deal and the install that attached it, as `places` gives it
    expect(mine.folder).toBe(`${ATTACHED}/d1/office`);
    expect(path.isAbsolute(mine.folder)).toBe(false);
    expect(mine.folder).toBe(val(await a.docs.places('d1', mine.docId))[0].folder);
  });

  it('lists a document that is in two places once, at its first place', async () => {
    const { root, vdr } = room();
    put(vdr, '07 Archive/Credit Agreement (copy).pdf', FA);
    const a = await indexed(root, vdr);
    const listed = val(await a.docs.list!('d1'));
    expect(listed.length).toBe(5);
    const docId = listed.find((d) => d.name.startsWith('Credit'))!.docId;
    const [first, copy] = val(await a.docs.places('d1', docId));
    expect(copy.folder).not.toBe(first.folder);
    const mine = listed.filter((d) => d.docId === docId);
    expect(mine.length).toBe(1);
    expect(mine[0].folder).toBe(first.folder);
  });

  it('leaves out a document whose only folder was taken off the deal', async () => {
    const { root, vdr } = room();
    const extra = path.join(root, 'extra');
    put(extra, 'Side Letter.pdf', pdf('side letter'));
    let now: string[] | null = [vdr, extra];
    const a = pc(root, 'office', undefined, { folders: [vdr, extra], foldersNow: () => now });
    val(await a.docs.index('d1', [folder(vdr), folder(extra)]));
    await a.docs.settled('d1');
    expect(val(await a.docs.list!('d1')).map((d) => d.name)).toContain('Side Letter.pdf');
    now = [vdr];
    const names = val(await a.docs.list!('d1')).map((d) => d.name);
    expect(names).not.toContain('Side Letter.pdf');
    expect(names).toContain('Credit Agreement.pdf');
  });

  it('reports the first place still on the deal when the first place was taken off', async () => {
    const { root, vdr } = room();
    const extra = path.join(root, 'extra');
    put(extra, 'Credit Copy.pdf', FA);
    let now: string[] | null = [vdr, extra];
    const a = pc(root, 'office', undefined, { folders: [vdr, extra], foldersNow: () => now });
    val(await a.docs.index('d1', [folder(vdr)]));
    await a.docs.settled('d1');
    val(await a.docs.index('d1', [folder(extra)]));
    await a.docs.settled('d1');
    const credit = val(await a.docs.list!('d1')).find((d) => d.name === 'Credit Agreement.pdf')!;
    expect(credit.folder).toBe('vdr/01 Legal');
    now = [extra];
    const after = val(await a.docs.list!('d1')).filter((d) => d.docId === credit.docId);
    expect(after.map((d) => d.folder)).toEqual(['extra']);
    expect(after[0].name).toBe('Credit Copy.pdf');
  });

  it('lists 10,000 documents in one call, each with only the listing keys', async () => {
    const root = room().root;
    const vdr = path.join(root, 'vdr');
    const line = (n: number) => ({
      v: 1, pc: 'office', at: '2026-11-01T00:00:00.000Z', docId: `doc_${n}`, hash: `h${n}`,
      name: `File ${n}.pdf`, folder: vdr, rel: `Box ${n % 10}/File ${n}.pdf`, size: 100, words: ['alpha'],
      summary: 'a summary',
    });
    keepLines(root, Array.from({ length: 10000 }, (_, n) => line(n)));
    const a = pc(root, 'office');
    const listed = val(await a.docs.list!('d1'));
    expect(listed.length).toBe(10000);
    for (const d of listed) expect(Object.keys(d).sort()).toEqual(LISTING_KEYS);
  });

  it('lists nothing for a deal with no documents', async () => {
    const a = pc(room().root, 'office');
    expect(val(await a.docs.list!('d1'))).toEqual([]);
  });
});
