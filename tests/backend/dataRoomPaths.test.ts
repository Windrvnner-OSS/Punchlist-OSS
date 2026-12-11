import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { sha256 } from '../../src/domain/sha256';
import { isFullDataRoomPath } from '../../src/domain/dataRoomPath';
import { resultValue } from '../../src/domain/result';
import { folder, idOf, keepLines, pc, pdf, put, tmp } from './docsKit';

vi.setConfig(processDeadlines('testTimeout'));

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

function symlinkParentRoom() {
  const root = tmp();
  const caller = path.join(root, 'caller');
  const physical = path.join(root, 'physical');
  const lease = pdf('Selected lease');
  const appendix = pdf('Selected appendix');
  const otherLease = pdf('Unselected lease');
  put(caller, 'Lease.pdf', otherLease);
  put(physical, 'Lease.pdf', lease);
  put(physical, 'child/Appendix.pdf', appendix);
  const child = path.join(physical, 'child');
  if (process.platform === 'win32') return { root, selected: `${child}\\..`, lease, appendix };
  symlinkSync(child, `${caller}/link`, 'dir');
  return { root, selected: `${caller}/link/..`, lease, appendix };
}

it('scans and indexes the actual files in an absolute folder with a parent segment', async () => {
  const { root, selected, lease, appendix } = symlinkParentRoom();
  const { docs } = pc(root, 'office', undefined, { folders: [selected] });
  expect(resultValue(await docs.scanFolder(selected)).files).toBe(2);
  async function indexRoom() {
    resultValue(await docs.index('d1', [folder(selected)]));
    await docs.settled('d1');
    return docs.records('d1').map(({ folder, rel, docId }) => ({ folder, rel, docId }));
  }
  const indexed = await indexRoom();
  expect(indexed).toEqual([
    { folder: selected, rel: 'Lease.pdf', docId: idOf(lease) },
    { folder: selected, rel: 'child/Appendix.pdf', docId: idOf(appendix) },
  ]);
  const separator = path.sep;
  unlinkSync(`${selected}${separator}child${separator}Appendix.pdf`);
  expect(await indexRoom()).toEqual([indexed[0]]);
});

it('reopens a retained citation in an absolute folder with a parent segment', async () => {
  const { root, selected, lease } = symlinkParentRoom();
  const name = 'Lease.pdf';
  const docId = idOf(lease);
  keepLines(root, [{
    v: 1, pc: 'office', at: '2026-12-04T00:00:00.000Z', folder: selected, name, rel: name,
    docId, hash: sha256(lease), pages: 1, size: lease.length,
  }]);
  const { docs } = pc(root, 'office', undefined, { folders: [] });
  const reopened = resultValue(await docs.readDocumentFile('d1', { doc: name, docId }));
  expect(readFileSync(reopened.path)).toEqual(Buffer.from(lease));
});
