import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { clock, folder, keepLines, pc, put, tmp, val } from './docsKit';
import { bar } from './barFolders';

function closedFolderRead(root: string, rel: string) {
  return { v: 1, pc: 'office', docId: '', at: clock(), read: root, shut: [rel] };
}

it('qualifies unread notices with distinct deal folder names', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  keepLines(root, ['/Seller VDR', '/Buyer VDR'].map((room) => closedFolderRead(room, '03 Legal')));
  expect(docs.unread!('d1').map(({ noticePath }) => noticePath)).toEqual(['Buyer VDR/03 Legal', 'Seller VDR/03 Legal']);
});

it('keeps both same-named unread notices in ID order regardless of journal order', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  const rooms = ['/Buyer/VDR', '/Seller/VDR'];
  const read = (dealId: string, roots: string[]) => {
    keepLines(root, roots.map((room) => closedFolderRead(room, 'Legal')), dealId);
    return docs.unread!(dealId);
  };
  const first = read('first', rooms);
  const second = read('second', [...rooms].reverse());
  expect(first.map(({ noticePath }) => noticePath)).toEqual(['VDR/Legal', 'VDR/Legal']);
  expect(new Set(first.map(({ path }) => path))).toEqual(new Set(['/Buyer/VDR/Legal', '/Seller/VDR/Legal']));
  const ids = first.map(({ id }) => id);
  expect(ids).toEqual([...ids].sort());
  expect(second).toEqual(first);
});

it('uses Windows separators in the full unread folder path', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  keepLines(root, [closedFolderRead('C:\\Deals\\VDR', 'Legal/Restricted')]);
  expect(docs.unread!('d1')).toEqual([
    { id: expect.any(String), path: 'C:\\Deals\\VDR\\Legal\\Restricted', noticePath: 'Legal/Restricted' },
  ]);
});

it('preserves the saved POSIX root in the full unread folder path', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  keepLines(root, [closedFolderRead('//Deals/link/../VDR', 'Legal/Restricted')]);
  expect(docs.unread!('d1').map(({ path }) => path)).toEqual(['//Deals/link/../VDR/Legal/Restricted']);
});

const closedSections = Array.from({ length: 7 }, (_, index) => `Reports ${index + 1}`);

function sameNamedRooms(root: string) {
  const rooms = ['Buyer', 'Seller'].map((side) => path.join(root, side, 'VDR'));
  for (const room of rooms) {
    put(room, 'index.csv', 'Item,Value\nline index,index\n');
    for (const section of closedSections) fs.mkdirSync(path.join(room, section));
  }
  return rooms;
}

it('returns all unread folders from same-named deal folders', async () => {
  const root = tmp();
  const rooms = sameNamedRooms(root);
  const restore = bar(() => rooms.flatMap((room) => closedSections.map((section) => path.join(room, section))));
  try {
    const { docs } = pc(root, 'office', undefined, { folders: rooms });
    val(await docs.index('d1', rooms.map(folder)));
    await docs.settled('d1');
    const unread = docs.unread!('d1');
    expect(unread).toHaveLength(14);
    expect(new Set(unread.map(({ id }) => id)).size).toBe(14);
    const expectedPaths = rooms.flatMap((room) => closedSections.map((section) => path.join(room, section)));
    expect(unread.map((entry) => entry.path).sort()).toEqual(expectedPaths.sort());
  } finally {
    restore();
  }
});

it('keeps unread folder IDs and paths when another deal folder is added', async () => {
  const root = tmp();
  const rooms = sameNamedRooms(root);
  const saved = rooms.slice(0, 1);
  const restore = bar(() => rooms.flatMap((room) => closedSections.map((section) => path.join(room, section))));
  try {
    const { docs } = pc(root, 'office', undefined, { folders: saved, foldersNow: () => saved });
    val(await docs.index('d1', saved.map(folder)));
    await docs.settled('d1');
    const details = () => docs.unread!('d1').map(({ id, path }) => ({ id, path }));
    const first = details();
    expect(first).toHaveLength(7);

    saved.push(rooms[1]);
    val(await docs.index('d1', saved.map(folder)));
    await docs.settled('d1');
    expect(details()).toEqual(expect.arrayContaining(first));
  } finally {
    restore();
  }
});

it('preserves literal backslashes in POSIX room names shown in unread notices', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  const rooms = ['/deals/Buyer\\VDR', '/deals/Seller\\VDR'];
  keepLines(root, rooms.map((room) => closedFolderRead(room, '03 Legal')));
  expect(docs.unread!('d1').map(({ noticePath }) => noticePath)).toEqual([
    'Buyer\\VDR/03 Legal',
    'Seller\\VDR/03 Legal',
  ]);
});

it.each([
  ['C:/Deals/VDR', 'C:/Deals/VDR/Legal/Restricted'],
  ['C:/Deals\\VDR/', 'C:/Deals\\VDR/Legal\\Restricted'],
])('keeps the saved spelling of Windows root %s in full unread paths', (room, expected) => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  keepLines(root, [closedFolderRead(room, 'Legal/Restricted')]);
  expect(docs.unread!('d1').map(({ path }) => path)).toEqual([expected]);
});

it('does not add a leading slash to an unread notice for a saved POSIX filesystem root', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  keepLines(root, [closedFolderRead('/', 'Legal'), closedFolderRead('C:\\Deals\\VDR', 'Legal')]);
  expect(docs.unread!('d1').map(({ noticePath }) => noticePath)).toEqual(['Legal', 'VDR/Legal']);
});
