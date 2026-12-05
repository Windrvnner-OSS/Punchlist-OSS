// @vitest-environment node
import path from 'node:path';
import { expect, it } from 'vitest';
import { isFullDataRoomPath } from '../../src/domain/dataRoomPath';
import { pc, put, tmp } from './docsKit';

const refusal = { ok: false, error: { kind: 'rejected', message: 'Give the full path of the data room folder' } };

it.each([
  ['/', true, false], ['C:/', false, true], ['D:\\', false, true],
  ['\\\\server\\share', false, true], ['//server/share', true, true],
  ['\\server', false, false], ['D:Room', false, false],
])('distinguishes POSIX and Windows roots in %s', (path, posix, windows) => {
  expect(isFullDataRoomPath(path, 'posix')).toBe(posix);
  expect(isFullDataRoomPath(path, 'win32')).toBe(windows);
});

it('requires a native absolute path before scanning a data room', async () => {
  const root = tmp();
  const room = path.join(root, 'Room');
  put(room, 'notes.txt', 'Some notes');
  const { docs } = pc(root, 'office');
  expect(await docs.scanFolder('Room')).toEqual(refusal);
  expect(await docs.scanFolder(room)).toMatchObject({ ok: true, value: { files: 1 } });
});

it('refuses a relative local copy before looking for missing folders', async () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  expect(await docs.locateTop(['d1'], root, 'Room')).toEqual(refusal);
  expect(await docs.locateTop(['d1'], root, root)).toEqual({ ok: true, value: [] });
});

it('refuses a mixed list before saving any local placement', async () => {
  const root = tmp();
  const source = path.join(root, 'Room');
  const local = path.join(root, 'Moved');
  put(local, 'notes.txt', 'Some notes');
  const { docs, local: localStore } = pc(root, 'office', undefined, { folders: [source] });
  const good = { dealId: 'd1', folder: source, local };
  expect(await docs.placeFolders([good, { ...good, local: 'Room' }])).toEqual(refusal);
  expect(localStore.read('folder-rules.json')).toBeNull();
  expect(await docs.placeFolders([good])).toEqual({ ok: true, value: 1 });
});
