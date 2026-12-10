import { expect, it } from 'vitest';
import { clock, keepLines, pc, tmp } from './docsKit';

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
