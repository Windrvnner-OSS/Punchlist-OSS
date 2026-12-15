import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { clock, folder, keepLines, olderLine, pc, put, tmp, val } from './docsKit';
import { bar } from './barFolders';
import { collectUnreadFolders } from '../../src/backend/unreadFolders';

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
  const reading = () => new Map([['office', { at: clock(), shut: ['Legal'], opened: [] as string[] }]]);
  const shuts = new Map([['/', reading()], ['C:\\Deals\\VDR', reading()]]);
  const unread = collectUnreadFolders({ shuts, sight: new Map() }, [], null, () => false);
  expect(unread.map(({ noticePath }) => noticePath)).toEqual(['Legal', 'VDR/Legal']);
});

const roomPath = '/Deals/VDR';
const closedSection = 'Legal';

function laptopSighting(at: string) {
  return { ...olderLine(roomPath, Buffer.from('terms'), 'Legal/terms.csv', ['terms']), pc: 'laptop', at };
}

function laptopRead(at = clock()) {
  return { v: 1, pc: 'laptop', docId: '', at, read: roomPath };
}

it('an old reading from a PC still covers a closed folder, as a PC reading it later would', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  const oldAt = '2020-01-01T00:00:00.000Z';
  keepLines(root, [laptopSighting(oldAt), laptopRead(oldAt), closedFolderRead(roomPath, closedSection)]);
  expect(docs.unread!('d1')).toEqual([]);
});

it('a newer reading from the same PC replaces its old reading', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  const oldAt = '2020-01-01T00:00:00.000Z';
  const lines = [laptopSighting(oldAt), laptopRead(oldAt), closedFolderRead(roomPath, closedSection)];
  keepLines(root, lines);
  expect(docs.unread!('d1')).toEqual([]);
  keepLines(root, [...lines, { ...laptopRead(), shut: [closedSection] }]);
  expect(docs.unread!('d1').map(({ path }) => path)).toEqual(['/Deals/VDR/Legal']);
});

it('a closed folder missing from a deal folder this PC has is not listed', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  const room = path.join(root, 'vdr');
  fs.mkdirSync(path.join(room, 'Present'), { recursive: true });
  keepLines(root, [{ ...closedFolderRead(room, 'Present'), shut: ['Present', 'Gone'] }]);
  expect(docs.unread!('d1').map(({ path }) => path)).toEqual([path.join(room, 'Present')]);
});

it('a closed folder this PC may not stat stays listed, and a peer that opened it still covers it', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  const room = path.join(root, 'vdr');
  fs.mkdirSync(path.join(room, 'Present'), { recursive: true });
  const realStat = fs.statSync;
  const denied = (target: unknown) => typeof target === 'string' && target.endsWith('Present');
  fs.statSync = ((target, ...rest) => {
    if (denied(target)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return Reflect.apply(realStat, fs, [target, ...rest]);
  }) as typeof realStat;
  try {
    keepLines(root, [closedFolderRead(room, 'Present')]);
    expect(docs.unread!('d1').map(({ path }) => path)).toEqual([path.join(room, 'Present')]);
    const peerOpened = { v: 1, pc: 'laptop', docId: '', at: clock(), read: room, opened: ['Present'] };
    keepLines(root, [closedFolderRead(room, 'Present'), peerOpened]);
    expect(docs.unread!('d1')).toEqual([]);
  } finally {
    fs.statSync = realStat;
  }
});

it('a second PC that saw the document covers a folder the first PC closes', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  keepLines(root, [laptopSighting(clock()), laptopRead(), closedFolderRead(roomPath, closedSection)]);
  expect(docs.unread!('d1')).toEqual([]);
});

it('a PC seeing a document on its first run covers the folder only after its reading lands', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  const lines = [closedFolderRead(roomPath, closedSection), laptopSighting(clock())];
  keepLines(root, lines);
  expect(docs.unread!('d1').map(({ path }) => path)).toEqual(['/Deals/VDR/Legal']);
  keepLines(root, [...lines, laptopRead()]);
  expect(docs.unread!('d1')).toEqual([]);
});

it('a PC that closed a folder above cannot cover the folder below it', () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  const deep = { ...olderLine(roomPath, Buffer.from('terms'), 'Legal/Deep/terms.csv', ['terms']), pc: 'laptop' };
  const aboveClosed = { ...laptopRead(), shut: [closedSection] };
  keepLines(root, [{ ...deep, at: clock() }, aboveClosed, closedFolderRead(roomPath, 'Legal/Deep')]);
  expect(docs.unread!('d1').map(({ path }) => path)).toEqual(['/Deals/VDR/Legal', '/Deals/VDR/Legal/Deep']);
});
