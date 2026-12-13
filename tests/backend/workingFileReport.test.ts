// A working file that cannot be removed is reported through the app's error sink once a backend is composed, so the
// failure log keeps it (Decision: No error is thrown away). Before then it is a process warning.
import { processTimeout } from '../deadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { composeBackend } from '../../src/backend/compose';
import { StandInService } from '../../src/backend/service';
import {
  isolateClaim, moveThenCheck, placeWithoutReplacing, replaceFile, reportWorkingFilesTo,
} from '../../src/backend/temporaryFile.mjs';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout'));

let root = '';
afterEach(() => {
  vi.restoreAllMocks();
  installErrorNotes(undefined);
  reportWorkingFilesTo();
  fs.rmSync(root, { recursive: true, force: true });
});

it('goes to the error sink after the backend is composed, and not to a process warning', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'working-file-report-'));
  const home = (...parts: string[]) => path.join(root, ...parts);
  const backend = composeBackend({
    sharedPath: home('shared'), localPath: home('local'), workPath: home('work'),
    label: 'This PC', user: () => 'adoe', service: new StandInService(),
  });
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
  vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('held by another program'); });
  const target = home('saved.txt');
  replaceFile(target, 'kept');
  vi.restoreAllMocks();
  expect(fs.readFileSync(target, 'utf8')).toBe('kept');
  expect(notes.map((note) => note.what)).toEqual(['removing a working file']);
  expect(notes[0].text).toContain('held by another program');
  expect(warned).not.toHaveBeenCalled();
  await backend.close();
}, processTimeout);

it('does not unlink a peer file at a staging name after placement', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'working-file-report-'));
  const target = path.join(root, 'saved.txt');
  let peerFile!: string;
  replaceFile(target, 'kept', {
    place(temporary, destination) {
      fs.renameSync(temporary, destination);
      peerFile = path.join(root, path.basename(temporary));
      fs.writeFileSync(peerFile, 'peer work', { flag: 'wx' });
    },
  });
  expect(fs.readFileSync(target, 'utf8')).toBe('kept');
  expect(fs.existsSync(peerFile), 'the peer file was removed after placement').toBe(true);
  expect(fs.readFileSync(peerFile, 'utf8')).toBe('peer work');
});

it('cleans up only inside the private staging directory after placement', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'working-file-report-'));
  const target = path.join(root, 'saved.txt');
  const remove = vi.spyOn(fs, 'rmSync');
  replaceFile(target, 'kept');
  expect(fs.readFileSync(target, 'utf8')).toBe('kept');
  expect(remove).toHaveBeenCalledOnce();
  const stage = path.dirname(String(remove.mock.calls[0]![0]));
  expect(path.dirname(stage)).toBe(root);
  expect(path.basename(stage)).toMatch(/^punchlist-staging-/);
});

it('keeps an isolated copy reachable when an editor already holds its inode open', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'working-file-report-'));
  const live = path.join(root, 'live.csv');
  fs.writeFileSync(live, 'interrupted copy');
  const editor = fs.openSync(live, 'r+');
  try {
    const claim = fs.fstatSync(editor, { bigint: true });
    isolateClaim(live, claim, (bytes) => bytes.toString() === 'interrupted copy');
    expect(fs.existsSync(live)).toBe(false);
    fs.ftruncateSync(editor);
    fs.writeSync(editor, 'peer work', 0, 'utf8');
    fs.fsyncSync(editor);
    const recovery = fs.readdirSync(root).flatMap((name) => {
      const directory = path.join(root, name);
      return fs.readdirSync(directory).map((entry) => fs.readFileSync(path.join(directory, entry), 'utf8'));
    });
    expect(recovery).toEqual(['peer work']);
  } finally {
    fs.closeSync(editor);
  }
});

it('restores a concurrent replacement after a transient inspection failure', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'working-file-report-'));
  const live = path.join(root, 'live.csv');
  const peer = path.join(root, 'peer.csv');
  fs.writeFileSync(live, 'interrupted copy');
  fs.writeFileSync(peer, 'peer work');
  const claim = fs.lstatSync(live, { bigint: true });
  const rename = fs.renameSync;
  const stat = fs.lstatSync;
  let inspectOnce: string | undefined;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from === live) {
      rename(live, path.join(root, 'interrupted.csv'));
      rename(peer, live);
    }
    rename(from, to);
    if (from === live) inspectOnce = String(to);
  });
  vi.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
    if (inspectOnce !== undefined && file === inspectOnce) {
      inspectOnce = undefined;
      throw Object.assign(new Error('Inspection interrupted'), { code: 'EIO' });
    }
    return stat(file, options);
  });
  const reports: unknown[] = [];
  reportWorkingFilesTo((error) => reports.push(error));

  isolateClaim(live, claim, (bytes) => bytes.toString() === 'interrupted copy');

  expect(fs.readFileSync(live, 'utf8')).toBe('peer work');
  expect(reports).toContainEqual(expect.objectContaining({ code: 'EIO', message: 'Inspection interrupted' }));
});

it('rethrows the original rename error when both paths still exist', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'working-file-report-'));
  const source = path.join(root, 'source.csv');
  const destination = path.join(root, 'destination.csv');
  fs.writeFileSync(source, 'source workbook');
  fs.writeFileSync(destination, 'stale workbook');
  const busy = Object.assign(new Error('Rename refused'), { code: 'EBUSY' });
  vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
    throw busy;
  });

  expect(() => moveThenCheck(source, destination)).toThrow(expect.toSatisfy((error: unknown) => error === busy));
  expect(fs.readFileSync(source, 'utf8')).toBe('source workbook');
  expect(fs.readFileSync(destination, 'utf8')).toBe('stale workbook');
});

it('restores the peer file when isolating it succeeds but reports EBUSY', () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'working-file-report-'));
  const live = path.join(root, 'live.csv');
  const peer = path.join(root, 'peer.csv');
  fs.writeFileSync(live, 'interrupted copy');
  fs.writeFileSync(peer, 'peer work');
  const claim = fs.lstatSync(live, { bigint: true });
  const rename = fs.renameSync;
  const failure = Object.assign(new Error('Isolation acknowledgment lost'), { code: 'EBUSY' });
  vi.spyOn(fs, 'renameSync').mockImplementationOnce((from, to) => {
    rename(live, path.join(root, 'interrupted.csv'));
    rename(peer, live);
    rename(from, to);
    throw failure;
  });
  const reports: unknown[] = [];
  reportWorkingFilesTo((error) => reports.push(error));

  expect(() => isolateClaim(live, claim, (bytes) => bytes.toString() === 'interrupted copy')).not.toThrow();
  expect(fs.readFileSync(live, 'utf8')).toBe('peer work');
  expect(reports).toContain(failure);
});

it.each(['link', 'copy', 'failed save'])(
  'goes to the error sink after the backend is composed, and not to a process warning (%s)',
  async (placement) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'working-file-report-'));
    const home = (...parts: string[]) => path.join(root, ...parts);
    const backend = composeBackend({
      sharedPath: home('shared'), localPath: home('local'), workPath: home('work'),
      label: 'This PC', user: () => 'adoe', service: new StandInService(),
    });
    const notes: ErrorNote[] = [];
    installErrorNotes((note) => notes.push(note));
    const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('held by another program'); });
    const target = home('saved.txt');
    const reportLink = vi.fn();
    if (placement === 'failed save') {
      fs.writeFileSync(target, 'kept');
      const failure = new Error('rename refused');
      vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw failure; });
      expect(() => replaceFile(target, 'unsaved')).toThrow(failure);
    } else {
      if (placement === 'copy') {
        const refusal = Object.assign(new Error('links not supported'), { code: 'ENOTSUP' });
        vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw refusal; });
      }
      replaceFile(target, 'kept', {
        place: (temporary, file) => placeWithoutReplacing(temporary, file, undefined, { reportLinkFailure: reportLink }),
      });
      if (placement === 'copy') expect(reportLink).toHaveBeenCalledWith(expect.objectContaining({ code: 'ENOTSUP' }));
    }
    vi.restoreAllMocks();
    expect(fs.readFileSync(target, 'utf8')).toBe('kept');
    expect(notes.map((note) => note.what)).toEqual(['removing a working file']);
    expect(notes[0].text).toContain('held by another program');
    expect(warned).not.toHaveBeenCalled();
    await backend.close();
  },
);
