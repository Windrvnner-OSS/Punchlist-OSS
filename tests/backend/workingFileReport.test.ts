// A working file that cannot be removed is reported through the app's error sink once a backend is composed, so the
// failure log keeps it (Decision: No error is thrown away). Before then it is a process warning.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { composeBackend } from '../../src/backend/compose';
import { StandInService } from '../../src/backend/service';
import { placeWithoutReplacing, replaceFile, reportWorkingFilesTo } from '../../src/backend/temporaryFile.mjs';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';

let root = '';
afterEach(() => {
  vi.restoreAllMocks();
  installErrorNotes(undefined);
  reportWorkingFilesTo();
  fs.rmSync(root, { recursive: true, force: true });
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
        place: (temporary, file) => placeWithoutReplacing(temporary, file, reportLink),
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
