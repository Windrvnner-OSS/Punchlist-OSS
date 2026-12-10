import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { replaceFile } from '../../src/backend/temporaryFile.mjs';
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

describe('the host keeps the error behind each fallback it takes', () => {
  it('records a failed registry read and falls back to no synced folders', async () => {
    const run = () => Promise.reject(new Error('reg: access is denied'));
    expect(await syncedFolders('win32', run)).toEqual([]);
    expect(whats()).toEqual(['reading the synced OneDrive folders']);
    expect(notes[0].text).toContain('access is denied');
  });

  it('stays quiet when the PC has no OneDrive sync entries and records any other registry failure', async () => {
    const absentText = 'Command failed: reg query\nERROR: The system was unable to find the specified registry key.';
    const absent = Object.assign(new Error(absentText), { code: 1 });
    expect(await syncedFolders('win32', () => Promise.reject(absent))).toEqual([]);
    expect(notes).toEqual([]);
    const denied = Object.assign(new Error('Command failed: reg query\nERROR: Access is denied.'), { code: 1 });
    expect(await syncedFolders('win32', () => Promise.reject(denied))).toEqual([]);
    expect(whats()).toEqual(['reading the synced OneDrive folders']);
  });

  it('records a failed machine id read and falls back to an empty identity', () => {
    const run = () => { throw new Error('whoami: not found'); };
    expect(machineIdentity('win32', run)).toBe('');
    expect(whats()).toEqual(['reading the machine identity']);
  });

  it('records a failed process check and still reads the folder as in touch', () => {
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-touch-'));
    const run = () => { throw new Error('tasklist: failed'); };
    expect(inTouchWith(shared, 'win32', run)()).toBe(true);
    expect(whats()).toEqual(['checking whether OneDrive is running']);
    fs.rmSync(shared, { recursive: true, force: true });
  }, processTimeout);

  it('records a failed trim and keeps the timer running', async () => {
    vi.useFakeTimers();
    const trim = vi.fn().mockRejectedValue(new Error('store busy'));
    const stop = startTrim({ trim });
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    stop();
    expect(trim.mock.calls.length).toBeGreaterThan(0);
    expect(whats()[0]).toBe('trimming the model service files');
  });

  it('stays quiet about a folder that is not there and records one that cannot be read', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-teams-'));
    expect(await teamFolders([root])).toEqual([]);
    expect(notes).toEqual([]);
    vi.spyOn(fs.promises, 'readdir').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    fs.mkdirSync(path.join(root, 'Punchlist'));
    expect(await teamFolders([root])).toEqual([]);
    expect(whats().length).toBeGreaterThan(0);
    fs.rmSync(root, { recursive: true, force: true });
  }, processTimeout);

  it('reports a working file it could not remove and keeps the saved result', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-replace-'));
    const target = path.join(folder, 'saved.txt');
    const warned = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('held by another program'); });
    replaceFile(target, 'kept');
    expect(fs.readFileSync(target, 'utf8')).toBe('kept');
    expect(warned).toHaveBeenCalledWith(expect.objectContaining({ message: 'held by another program' }), {
      code: 'PUNCHLIST_WORKING_FILE_KEPT',
    });
    vi.restoreAllMocks();
    fs.rmSync(folder, { recursive: true, force: true });
  }, processTimeout);
});
