import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, vi } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { PendingSaves } from '../../src/backend/pendingSaves';
import { sealSave } from '../../src/backend/sealedSave';
import { SharedFolderAdapter } from '../../src/backend/sharedFolderAdapter';
import { waitedTestTimeout } from '../deadlines';

const roots: string[] = [];
// Deleting up to 20,000 sealed files from real disk took longer than Vitest's default 10 s hook deadline on Windows.
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}, waitedTestTimeout);

export function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sealed-folder-'));
  roots.push(root);
  const shared = path.join(root, 'team');
  const local = path.join(root, 'private');
  const folder = nodeFolder(shared, [], 'shared');
  const privateFolder = nodeFolder(local, []);
  const pending = new PendingSaves(privateFolder, shared);
  const adapter = new SharedFolderAdapter(folder, pending, () => true);
  return { shared, folder, privateFolder, pending, adapter };
}

export function save(index = 0) {
  return sealSave('check', 'deal', `save-${index}`, [index], Buffer.from(`source ${index}`));
}

export const failure = (code: string) => Object.assign(new Error(code), { code });


export function holdSharedStage(shared: string, code: string) {
  const write = fs.writeFileSync;
  return vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
    if (typeof file === 'string' && path.dirname(file) === shared) throw failure(code);
    write(file, data, options);
  });
}

/** Call through to real disk and classify fsyncs by the live descriptor, not its reused number. */
export function countFolderReads(root: string) {
  const descriptors = new Map<number, string>();
  const reads: string[] = [];
  const flushes: string[] = [];
  const parentFlushes: string[] = [];
  const { openSync, closeSync, readFileSync, fsyncSync } = fs;
  const open = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    const fd = openSync(file, flags, mode);
    if (typeof file === 'string') descriptors.set(fd, file);
    return fd;
  });
  const close = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
    descriptors.delete(fd);
    closeSync(fd);
  });
  const read = vi.spyOn(fs, 'readFileSync').mockImplementation((file, options) => {
    const name = typeof file === 'number' ? descriptors.get(file) : file;
    if (typeof name === 'string' && path.dirname(name) === root) reads.push(path.basename(name));
    return readFileSync(file, options);
  });
  const flush = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
    const name = descriptors.get(fd);
    if (name === root) {
      flushes.push('');
      // The durable reader keeps the verified file open until its parent flush completes.
      for (const file of descriptors.values()) {
        if (path.dirname(file) === root) parentFlushes.push(path.basename(file));
      }
    } else if (name && path.dirname(name) === root) {
      flushes.push(path.basename(name));
    }
    fsyncSync(fd);
  });
  return { reads, flushes, parentFlushes, stop: () => {
    for (const spy of [open, close, read, flush]) spy.mockRestore();
  } };
}
