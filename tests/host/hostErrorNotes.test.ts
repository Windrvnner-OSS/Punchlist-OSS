import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { placeWithoutReplacing, replaceFile } from '../../src/backend/temporaryFile.mjs';
import { inTouchWith, machineIdentity, startTrim, syncedFolders, teamFolders } from '../../src/host/platform';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';

const notes: ErrorNote[] = [];
installErrorNotes((note) => notes.push(note));
afterEach(() => {
  notes.length = 0;
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const whats = () => notes.map((note) => note.what);

describe('the host keeps diagnostics when it rejects or falls back', () => {
  it('rejects when the registry command fails and keeps its diagnostic', async () => {
    const failure = new Error('reg: access is denied');
    await expect(syncedFolders('win32', () => Promise.reject(failure))).rejects.toMatchObject({
      message: 'Could not read the synced OneDrive folders',
      cause: failure,
    });
  });

  it('stays quiet for a missing OneDrive registry key but rejects access denied with the same exit code', async () => {
    const absentText = 'Command failed: reg query\nERROR: The system was unable to find the specified registry key.';
    const absent = Object.assign(new Error(absentText), { code: 1 });
    expect(await syncedFolders('win32', () => Promise.reject(absent))).toEqual([]);
    expect(notes).toEqual([]);
    const denied = Object.assign(new Error('Command failed: reg query\nERROR: Access is denied.'), { code: 1 });
    await expect(syncedFolders('win32', () => Promise.reject(denied))).rejects.toMatchObject({
      message: 'Could not read the synced OneDrive folders',
      code: 1,
      cause: denied,
    });
  });

  it('records a failed machine id read and falls back to an empty identity', () => {
    const run = () => { throw new Error('whoami: not found'); };
    expect(machineIdentity('win32', run)).toEqual({ id: '', owner: '' });
    expect(whats()).toEqual(['reading the machine identity']);
  });

  it('records a failed process check and still reads the folder as in touch', () => {
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-touch-'));
    const run = () => { throw new Error('tasklist: failed'); };
    expect(inTouchWith(shared, 'win32', run)()).toBe(true);
    expect(whats()).toEqual(['checking whether OneDrive is running']);
    fs.rmSync(shared, { recursive: true, force: true });
  });

  it('records a failed trim and keeps the timer running', async () => {
    vi.useFakeTimers();
    const trim = vi.fn().mockRejectedValue(new Error('store busy'));
    const stop = startTrim({ trim });
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    stop();
    expect(trim.mock.calls.length).toBeGreaterThan(0);
    expect(whats()[0]).toBe('trimming the model service files');
  });

  it('skips missing and non-directory candidates quietly but rejects an unreadable candidate', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-teams-'));
    const candidate = path.join(root, 'Punchlist');
    try {
      expect(await teamFolders([root], {})).toEqual([]);
      fs.writeFileSync(candidate, '');
      expect(await teamFolders([root], {})).toEqual([]);
      expect(notes).toEqual([]);
      fs.unlinkSync(candidate);
      fs.mkdirSync(candidate);
      const denied = Object.assign(new Error('readdir: access is denied'), { code: 'EACCES' });
      vi.spyOn(fs.promises, 'readdir').mockRejectedValue(denied);
      await expect(teamFolders([root], {})).rejects.toMatchObject({
        message: `Could not read the Punchlist folder candidate ${candidate}`,
        code: 'EACCES',
        cause: denied,
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a working file it could not remove and keeps the saved result', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-replace-'));
    const target = path.join(folder, 'saved.txt');
    const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('held by another program'); });
    const reportLink = vi.fn();
    replaceFile(target, 'kept', {
      place: (temporary, file) => placeWithoutReplacing(temporary, file, undefined, { reportLinkFailure: reportLink }),
    });
    expect(reportLink).not.toHaveBeenCalled();
    expect(fs.readFileSync(target, 'utf8')).toBe('kept');
    expect(warned).toHaveBeenCalledWith(expect.objectContaining({ message: 'held by another program' }), {
      code: 'PUNCHLIST_WORKING_FILE_KEPT',
    });
    vi.restoreAllMocks();
    fs.rmSync(folder, { recursive: true, force: true });
  });
});
