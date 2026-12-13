import { processTimeout } from '../deadlines';
import { keepFamily } from './docsKit';
import { describe, it, expect, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import path from 'node:path';
import fs from 'node:fs';
import {
  ATTACHED, ATTACHED_ROOM, attachedRoomFor, roomPath, shownAsked, shownFolder, shownPath,
} from '../../src/backend/roomPath';
import { FA, folder, keepLines, pc, pdf, put, room, val } from './docsKit';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const IN_APP = 'Attachments (in the app)';

const LISTING_KEYS = ['docId', 'folder', 'name', 'state'];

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
    // shown as the attachments room, with no marker, deal or install (#1678); the model's path keeps them
    expect(mine.folder).toBe(ATTACHED_ROOM);
    const record = a.docs.records('d1').find((r) => r.docId === attached.docId)!;
    expect(roomPath(record)).toBe('@attachments/d1/office/Budget.pdf');
    expect(path.isAbsolute(mine.folder)).toBe(false);
    expect(mine.folder).toBe(val(await a.docs.places('d1', mine.docId))[0].folder);
  });

  it('renames the attachments folder once an indexed folder named Attachments appears (#2266)', async () => {
    const { root, vdr } = room();
    const a = await indexed(root, vdr);
    const attached = val(await a.docs.attach('d1', { name: 'Budget.pdf', bytes: pdf('budget') }));
    const shown = async () => val(await a.docs.list!('d1')).find((d) => d.docId === attached.docId)!.folder;
    expect(await shown()).toBe(ATTACHED_ROOM);
    put(vdr, 'Attachments/Side Letter.pdf', pdf('side letter'));
    val(await a.docs.index('d1', [folder(vdr)]));
    await a.docs.settled('d1');
    expect(await shown()).toBe(IN_APP);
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

  it('lists a copy as missing when its only folder still on the deal lost the file (#2263)', async () => {
    const { root, vdr } = room();
    const extra = path.join(root, 'extra');
    put(extra, 'Credit Copy.pdf', FA);
    let now: string[] | null = [vdr, extra];
    const options = { folders: [vdr, extra], foldersNow: () => now };
    const a = pc(root, 'office', undefined, options);
    val(await a.docs.index('d1', [folder(vdr)]));
    await a.docs.settled('d1');
    val(await a.docs.index('d1', [folder(extra)]));
    await a.docs.settled('d1');
    const credit = val(await a.docs.list!('d1')).find((d) => d.name === 'Credit Agreement.pdf')!;
    now = [extra];
    options.folders = [extra];
    fs.rmSync(path.join(extra, 'Credit Copy.pdf'));
    const after = val(await a.docs.list!('d1')).find((d) => d.docId === credit.docId)!;
    const confirmed = await a.docs.confirmPresent('d1', [credit.docId]);
    expect({ listed: after.state?.present, confirmed: confirmed.present.length }).toEqual({ listed: false, confirmed: 0 });
    expect(after.state?.present).toBe(false);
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

describe('the folder shown for an attached place (#1678)', () => {
  it('names the attachments room in places, for a document in the data room and attached, either order', async () => {
    for (const attachFirst of [true, false]) {
      const root = room().root;
      const line = (at: string, place: { folder: string; rel: string }) => ({
        v: 1, pc: 'office', at, docId: 'doc_1', hash: 'h1', name: 'Credit.pdf', size: 100, words: ['alpha'], ...place,
      });
      const earlier = '2026-11-01T00:00:00.000Z';
      const later = '2026-11-02T00:00:00.000Z';
      const dataRoom = { folder: path.join(root, 'vdr'), rel: '01 Legal/Credit.pdf' };
      const inApp = { folder: ATTACHED, rel: 'd1/office/doc_1.pdf' };
      const attachedLine = line(attachFirst ? earlier : later, inApp);
      const dataRoomLine = line(attachFirst ? later : earlier, dataRoom);
      keepLines(root, attachFirst ? [attachedLine, dataRoomLine] : [dataRoomLine, attachedLine]);
      const a = pc(root, 'office');
      const record = a.docs.records('d1')[0];
      const own = [record, ...(record.copies ?? [])].map((p) => p.folder === ATTACHED);
      expect(own).toEqual(attachFirst ? [true, false] : [false, true]);
      const shown = val(await a.docs.places('d1', 'doc_1')).map((p) => p.folder);
      expect(shown).toEqual(attachFirst ? [ATTACHED_ROOM, 'vdr/01 Legal'] : ['vdr/01 Legal', ATTACHED_ROOM]);
      // the listing gives the record's own first place, shown the same way as places()[0]
      const listing = val(await a.docs.list!('d1'));
      expect(listing.map((d) => d.folder)).toEqual([shown[0]]);
    }
  });

  it('names the attachments room for every draft of an attached document', async () => {
    const { root } = room();
    const a = pc(root, 'office');
    const first = val(await a.docs.attach('d1', { name: 'SPA v1.pdf', bytes: pdf('spa march') }));
    const second = val(await a.docs.attach('d1', { name: 'SPA v2.pdf', bytes: pdf('spa april') }));
    a.docs.describe('d1', first.docId, {
      summary: 'First revision', keywords: [], stated: { version: { page: 1, quote: 'Edition 1' } },
    });
    a.docs.describe('d1', second.docId, {
      summary: 'Second revision', keywords: [], stated: { version: { page: 1, quote: 'Edition 2' } },
    });
    keepFamily(a.docs, 'd1', [first.docId, second.docId]);
    const drafts = val(await a.docs.drafts('d1', first.docId));
    expect(drafts.map((draft) => draft.docId).sort()).toEqual([first.docId, second.docId].sort());
    for (const d of drafts) expect(d.folder).toBe(ATTACHED_ROOM);
  });

  it('shows an attached place as the attachments room and any other place by its room path', () => {
    const attached = { folder: ATTACHED, rel: 'd1/office/Budget.pdf', name: 'Budget.pdf' };
    expect(shownFolder(attached, ATTACHED_ROOM)).toBe(ATTACHED_ROOM);
    expect(shownFolder({ folder: '/x/vdr', rel: '01 Legal/Deep/A.pdf' }, ATTACHED_ROOM)).toBe('vdr/01 Legal/Deep');
    expect(shownFolder({ folder: 'C:\\x\\vdr', rel: 'A.pdf' }, ATTACHED_ROOM)).toBe('vdr');
    const backslashed = { folder: 'C:\\x\\vdr', rel: '01 Legal\\Deep\\A.pdf' };
    expect(shownFolder(backslashed, ATTACHED_ROOM)).toBe('vdr/01 Legal/Deep');
    const record = { folder: ATTACHED, rel: 'd1/office/doc_1.pdf', name: 'Budget.pdf' };
    expect(shownPath(record, ATTACHED_ROOM)).toBe('Attachments/Budget.pdf');
    expect(shownPath({ folder: '/x/vdr', rel: '01 Legal/A.pdf' }, ATTACHED_ROOM)).toBe('vdr/01 Legal/A.pdf');
  });
});

describe('the attached folder when a data-room folder has the same name (#1678)', () => {
  const at = (folder: string, rel: string, extra: object = {}) => ({ folder, rel, ...extra });

  it.each([
    ['no such folder', [at('/x/vdr', '01 Legal/A.pdf')], ATTACHED_ROOM],
    ['a top folder Attachments', [at('/x/vdr', 'Attachments/Legal/x.pdf')], IN_APP],
    ['a top folder attachments in lower case', [at('/x/vdr', 'attachments/x.pdf')], ATTACHED_ROOM],
    ['a nested VDR/Attachments', [at('/x', 'VDR/Attachments/x.pdf')], IN_APP],
    ['a nested vdr/attachments', [at('/x', 'vdr/attachments/x.pdf')], ATTACHED_ROOM],
    ['a numbered folder 1. Attachments', [at('/x', 'vdr/1. Attachments/x.pdf')], ATTACHED_ROOM],
    ['a folder named Attachments folder', [at('/x', 'vdr/Attachments folder/x.pdf')], ATTACHED_ROOM],
    ['a deal folder itself named Attachments', [at('C:\\rooms\\Attachments', 'Legal/x.pdf')], IN_APP],
    ['an unrelated Attachment-forms', [at('/x/vdr', 'Attachment-forms/x.pdf')], ATTACHED_ROOM],
    ['a file named Attachments.pdf, which is no folder', [at('/x/vdr', 'Legal/Attachments.pdf')], ATTACHED_ROOM],
    ['only attached places', [at(ATTACHED, 'Attachments/d1/office/x.pdf')], ATTACHED_ROOM],
    ['a clash only in a copy', [at('/x/vdr', 'Legal/x.pdf', { copies: [at('/y/Attachments', 'x.pdf')] })], IN_APP],
    ['a clash in a copy of an attached file', [at(ATTACHED, 'd1/o/x.pdf', { copies: [at('/x', 'Attachments/y.pdf')] })],
      IN_APP],
  ])('gives the attached folder its name for %s', (_what, places, want) => {
    expect(attachedRoomFor(places)).toBe(want);
  });

  it('finds the name of a 10,000-document deal at once, comparing each folder name only once', () => {
    let pathsRead = 0;
    const places = Array.from({ length: 10_000 }, (_, index) => ({
      folder: '/x/vdr',
      get rel() {
        pathsRead++;
        return `Box ${index}/Sub ${index % 7}/File ${index}.pdf`;
      },
    }));
    expect(attachedRoomFor(places)).toBe(ATTACHED_ROOM);
    expect(pathsRead).toBe(places.length);
  });

  it('shows the asked folder as the deal names it, and a path in it', () => {
    expect(shownAsked('@attachments/d1/office', IN_APP)).toBe(IN_APP);
    expect(shownAsked('@attachments/d1/office/Legal', IN_APP)).toBe(`${IN_APP}/Legal`);
    expect(shownAsked('@attachments', ATTACHED_ROOM)).toBe(ATTACHED_ROOM);
    expect(shownAsked('Attachments', IN_APP)).toBe('Attachments');
    const record = { folder: ATTACHED, rel: 'd1/office/doc_1.pdf', name: 'Budget.pdf' };
    expect(shownPath(record, IN_APP)).toBe(`${IN_APP}/Budget.pdf`);
    expect(shownFolder(record, IN_APP)).toBe(IN_APP);
  });

  /** a data room whose own folder is named Attachments, with a file attached in the app */
  const clashing = async (dataRoomName: string) => {
    const root = room().root;
    const line = (docId: string, name: string, place: { folder: string; rel: string }) => ({
      v: 1, pc: 'office', at: '2026-11-01T00:00:00.000Z', docId, hash: `h${docId}`, name, size: 100,
      words: [docId === 'doc_1' ? 'unrelated' : 'alpha'], ...place,
    });
    keepLines(root, [
      line('doc_1', 'Credit.pdf', { folder: path.join(root, dataRoomName), rel: 'Legal/Credit.pdf' }),
      line('doc_2', 'SPA v1.pdf', { folder: ATTACHED, rel: 'd1/office/doc_2.pdf' }),
      line('doc_3', 'SPA v2.pdf', { folder: ATTACHED, rel: 'd1/office/doc_3.pdf' }),
    ]);
    return pc(root, 'office');
  };

  it('tells the data-room folder and the attached one apart in places, list and drafts', async () => {
    const a = await clashing('Attachments');
    a.docs.describe('d1', 'doc_2', {
      summary: 'First revision', keywords: [], stated: { version: { page: 1, quote: 'Edition 1' } },
    });
    a.docs.describe('d1', 'doc_3', {
      summary: 'Second revision', keywords: [], stated: { version: { page: 1, quote: 'Edition 2' } },
    });
    keepFamily(a.docs, 'd1', ['doc_2', 'doc_3']);
    expect(val(await a.docs.places('d1', 'doc_1')).map((p) => p.folder)).toEqual(['Attachments/Legal']);
    expect(val(await a.docs.places('d1', 'doc_2')).map((p) => p.folder)).toEqual([IN_APP]);
    const listed = val(await a.docs.list!('d1'));
    expect(listed.map((d) => [d.docId, d.folder])).toEqual([
      ['doc_1', 'Attachments/Legal'], ['doc_2', IN_APP], ['doc_3', IN_APP],
    ]);
    const drafts = val(await a.docs.drafts('d1', 'doc_2'));
    expect(drafts.map((d) => d.docId).sort()).toEqual(['doc_2', 'doc_3']);
    for (const d of drafts) expect(d.folder).toBe(IN_APP);
    expect(roomPath(a.docs.records('d1').find((r) => r.docId === 'doc_2')!)).toBe('@attachments/d1/office/SPA v1.pdf');
  });

  it('counts a folder taken off the deal, so the room name agrees in list, places and attachedRoom', async () => {
    const root = room().root;
    const place = (docId: string, folder: string, rel: string) => ({
      v: 1, pc: 'office', at: '2026-11-01T00:00:00.000Z', docId, hash: docId, name: `${docId}.pdf`, size: 1,
      words: ['a'], folder, rel,
    });
    const clashing = path.join(root, 'Attachments');
    keepLines(root, [place('doc_1', clashing, 'x.pdf'), place('doc_2', ATTACHED, 'd1/office/doc_2.pdf')]);
    const a = pc(root, 'office', undefined, { folders: [], foldersNow: () => [] });
    expect(val(await a.docs.list!('d1')).map((d) => [d.docId, d.folder])).toEqual([['doc_2', IN_APP]]);
    expect(val(await a.docs.places('d1', 'doc_2')).map((p) => p.folder)).toEqual([IN_APP]);
    expect(a.docs.attachedRoom('d1')).toBe(IN_APP);
  });

  it('keeps the room name per deal until its records change, then finds it again', async () => {
    const root = room().root;
    const place = (n: number, rel: string) => ({
      v: 1, pc: 'office', at: '2026-11-01T00:00:00.000Z', docId: `doc_${n}`, hash: `h${n}`, name: `File ${n}.pdf`,
      size: 1, words: ['a'], folder: path.join(root, 'vdr'), rel,
    });
    const lines = Array.from({ length: 10000 }, (_, n) => place(n, `Box ${n}/File ${n}.pdf`));
    keepLines(root, lines);
    const a = pc(root, 'office');
    expect(a.docs.attachedRoom('d1')).toBe(ATTACHED_ROOM);
    const started = performance.now();
    expect(a.docs.attachedRoom('d1')).toBe(ATTACHED_ROOM);
    expect(performance.now() - started).toBeLessThan(5);
    const withLowercase = [...lines, place(10000, 'attachments/File.pdf')];
    keepLines(root, withLowercase);
    expect(a.docs.attachedRoom('d1')).toBe(ATTACHED_ROOM);
    keepLines(root, [...withLowercase, place(10001, 'Attachments/File.pdf')]);
    expect(a.docs.attachedRoom('d1')).toBe(IN_APP);
  });

  it('keeps the plain name in a deal with no such folder', async () => {
    const a = await clashing('Legal');
    expect(val(await a.docs.places('d1', 'doc_2')).map((p) => p.folder)).toEqual([ATTACHED_ROOM]);
    expect(val(await a.docs.list!('d1')).map((d) => d.folder)).toEqual(['Legal/Legal', ATTACHED_ROOM, ATTACHED_ROOM]);
  });
});

it('distinguishes readable scans, protected PDFs and undescribed documents', async () => {
  const { root, vdr } = room();
  const fixture = (name: string) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
  put(vdr, 'Protected.pdf', fixture('PasswordProtected.pdf'));
  const scanBytes = fixture('ImageOnly.pdf');
  put(vdr, 'Scan.pdf', scanBytes);
  const office = await indexed(root, vdr);
  const credit = val(await office.docs.list!('d1')).find(({ name }) => name === 'Credit Agreement.pdf')!;
  for (let attempt = 0; attempt < 3; attempt++) office.docs.undescribed('d1', credit.docId);
  const listed = val(await office.docs.list!('d1'));
  expect(listed.find(({ name }) => name === 'Protected.pdf')).toMatchObject({
    state: { present: true, read: { kind: 'unreadable', reason: expect.any(String) } },
  });
  const scan = listed.find(({ name }) => name === 'Scan.pdf')!;
  expect(scan).toMatchObject({
    state: { present: true, read: { kind: 'read' } },
  });
  const [wanted] = await office.docs.wanted('d1', [scan.docId]);
  expect(wanted.name).toBe('Scan.pdf');
  expect(Buffer.from(await wanted.read())).toEqual(scanBytes);
  expect(listed.find(({ docId }) => docId === credit.docId)).toMatchObject({
    state: { present: true, read: { kind: 'undescribed', tries: 3 } },
  });
  const restarted = pc(root, 'office');
  expect(val(await restarted.docs.list!('d1'))).toEqual(listed);
}, processTimeout);
