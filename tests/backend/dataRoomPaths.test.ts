import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { folderPlacement } from '../../src/backend/folderPlacement';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { sha256 } from '../../src/domain/sha256';
import { isFullDataRoomPath } from '../../src/domain/dataRoomPath';
import { resultValue } from '../../src/domain/result';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { memFolder } from '../adapters/memFolder';
import { folder, idOf, keepLines, pc, pdf, put, tmp } from './docsKit';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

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
}, processTimeout);

it('refuses a relative local copy before looking for missing folders', async () => {
  const root = tmp();
  const { docs } = pc(root, 'office');
  expect(await docs.locateTop(['d1'], root, 'Room')).toEqual(refusal);
  expect(await docs.locateTop(['d1'], root, root)).toEqual({ ok: true, value: [] });
}, processTimeout);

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
}, processTimeout);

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
}, processTimeout);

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
}, processTimeout);

it('Placing one folder keeps other saved rules', async () => {
  const root = tmp();
  const folder = path.join(root, 'Remote', 'Room');
  const local = path.join(root, 'Local', 'Room');
  const files = memFolder();
  const places = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [
    `deal-${index}`, { [folder]: index === 1 ? { correction: local } : local },
  ]));
  const rules = Array.from({ length: 500 }, (_, index) => ({
    from: path.join(root, `Former-${index}`), to: index === 1 ? { correction: local } : local,
  }));
  files.write('folders.json', JSON.stringify(places));
  files.write('folder-rules.json', JSON.stringify(rules));
  const options = { local: files, folders: async () => [folder], here: () => false, same: () => true };
  const selected = [{ dealId: 'new-deal', folder, local }];
  expect(await folderPlacement(options).placeFolders(selected)).toMatchObject({ ok: true, value: 1 });
  expect.soft(JSON.parse(files.read('folders.json')!)).toEqual({ ...places, 'new-deal': { [folder]: local } });
  expect.soft(JSON.parse(files.read('folder-rules.json')!).slice(0, rules.length)).toEqual(rules);

  const damaged = '{"original":';
  files.write('folders.json', damaged);
  const readBytes = files.readBytes;
  const blocked = vi.spyOn(files, 'readBytes').mockImplementation((name) => {
    if (name === 'folders.json') throw new Error('EACCES: permission denied, read');
    return readBytes(name);
  });
  try {
    await expect(folderPlacement(options).placeFolders(selected)).rejects.toMatchObject({
      message: expect.stringContaining('folders.json'),
      cause: expect.objectContaining({ message: 'EACCES: permission denied, read' }),
    });
  } finally {
    blocked.mockRestore();
  }
  expect.soft(files.read('folders.json')).toBe(damaged);
  expect(await folderPlacement(options).placeFolders(selected)).toMatchObject({ ok: true, value: 1 });
  const backup = files.list().find((name) => name.startsWith('folders.json.damaged-'));
  expect(backup && files.read(backup)).toBe(damaged);
});


it('reports a saved placement as placed even when writing its derived rule is refused', async () => {
  const root = tmp();
  const remoteRoot = path.join(root, 'Remote');
  const localRoot = path.join(root, 'Local');
  const folder = path.join(remoteRoot, 'Room');
  const local = path.join(localRoot, 'Room');
  const other = path.join(remoteRoot, 'Other Room');
  const otherLocal = path.join(localRoot, 'Other Room');
  const files = memFolder();
  const oldRules = JSON.stringify([{ from: path.join(root, 'Former'), to: localRoot }]);
  files.write('folder-rules.json', oldRules);
  const originalWrite = files.write;
  const blocked = vi.spyOn(files, 'write').mockImplementation((name, bytes) => {
    if (name === 'folder-rules.json') throw new Error('Rule write refused');
    originalWrite(name, bytes);
  });
  const options = {
    local: files,
    folders: async (id: string) => [id === 'chosen' ? folder : other],
    here: () => false,
    same: (id: string, _folder: string, candidate: string) => candidate === (id === 'chosen' ? local : otherLocal),
  };
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    const placed = await folderPlacement(options).placeFolders([{ dealId: 'chosen', folder, local }]);
    expect(placed).toMatchObject({ ok: true, value: 1 });
    expect(notes).toContainEqual(expect.objectContaining({
      what: expect.stringContaining('folder-rules.json'), text: expect.stringContaining('Rule write refused'),
    }));
  } finally {
    installErrorNotes(undefined);
    blocked.mockRestore();
  }
  expect(files.read('folder-rules.json')).toBe(oldRules);
  const reopened = folderPlacement(options);
  expect(reopened.localOf('chosen', folder)).toBe(local);
  expect(await reopened.findFolders(['other'])).toMatchObject({ ok: true, value: { placed: 1, missing: 0 } });
  expect(reopened.localOf('other', other)).toBe(otherLocal);
});

it.each(['folders.json', 'folder-rules.json'])('names %s when its saved data cannot be read', async (name) => {
  const root = tmp();
  const files = nodeFolder(root);
  const readBytes = files.readBytes!;
  files.write(name, 'Saved data');
  const local = { ...files, readBytes: (file: string) => {
    if (file === name) throw new Error('EIO: input/output error, read');
    return readBytes(file);
  } };
  const placements = folderPlacement({ local, folders: async () => [], here: () => false, same: () => false });
  await expect(placements.findFolders([])).rejects.toMatchObject({
    message: expect.stringContaining(path.join(root, name)),
    cause: expect.objectContaining({ message: 'EIO: input/output error, read' }),
  });
  expect(files.read(name)).toBe('Saved data');
});

it('names the folder placements file when saving is refused', () => {
  const root = tmp();
  const files = nodeFolder(root);
  const local = { ...files, write: () => { throw new Error('ENOSPC: no space left on device, write'); } };
  const placements = folderPlacement({ local, folders: async () => [], here: () => false, same: () => false });
  expect(() => placements.saveMapping('deal', '/old', '/new')).toThrow(expect.objectContaining({
    message: expect.stringContaining(path.join(root, 'folders.json')),
    cause: expect.objectContaining({ message: 'ENOSPC: no space left on device, write' }),
  }));
  expect(files.read('folders.json')).toBeNull();
});

it('does not fall back to the remote root while the local placement awaits recovery', async () => {
  const root = tmp();
  const files = nodeFolder(root);
  const recovery = 'folders.json.recovered-a6599631-4094-4fd5-9fe9-ffe4309297b1';
  const remote = path.join(root, 'remote');
  const local = path.join(root, 'local');
  files.write(recovery, JSON.stringify({ deal: { [remote]: local } }));
  const placement = folderPlacement({
    local: files, folders: async () => [remote], here: () => false, same: () => true,
  });
  expect(() => placement.localOf('deal', remote)).toThrow(recovery);
  await expect(placement.placeFolders([{ dealId: 'deal', folder: remote, local }])).rejects.toThrow(recovery);
  expect(files.list()).toEqual([recovery]);
});

it('finds folders after retaining malformed saved placements', async () => {
  const files = memFolder();
  const damaged = '{"places":';
  files.write('folders.json', damaged);
  const placement = folderPlacement({ local: files, folders: async () => [], here: () => false, same: () => false });
  expect(await placement.findFolders(['deal'])).toMatchObject({ ok: true, value: { placed: 0, missing: 0 } });
  const backup = files.list().find((name) => name.startsWith('folders.json.damaged-'));
  expect(backup && files.read(backup)).toBe(damaged);
});
