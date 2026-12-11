import fs from 'node:fs';
import { expect, test, vi } from 'vitest';
import { readLocalDataBytes, readLocalDataFile, retainLocalData } from '../../src/backend/localDataFile';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { isolateClaim } from '../../src/backend/temporaryFile.mjs';
import { tmp } from './docsKit';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

test.each([null, 'new selection'])('re-reads %j when a second rename finds the source gone', (replacement) => {
  const folder = nodeFolder(tmp());
  const file = 'selection.json';
  const damaged = '{"deal":';
  folder.write(file, damaged);
  const decode = (text: string | null): unknown => JSON.parse(text ?? 'null');
  const warn = vi.fn();
  const oldReader = {
    ...folder,
    move(from: string, to: string) {
      expect(readLocalDataFile(folder, file, decode, warn)).toBeNull();
      try {
        folder.move(from, to);
      } finally {
        if (replacement !== null) folder.write(file, JSON.stringify(replacement));
      }
    },
  };
  expect(readLocalDataFile(oldReader, file, decode, warn)).toBe(replacement);
  const backups = folder.list().filter((name) => name.startsWith(file + '.damaged-'));
  expect(backups).toHaveLength(1);
  expect(folder.read(backups[0]!)).toBe(damaged);
  expect(warn).toHaveBeenCalledTimes(1);
});

test('restores a valid replacement written after confirming damage but before moving the file', () => {
  const folder = nodeFolder(tmp());
  const file = 'selection.json';
  folder.write(file, '{"deal":');
  const racingFolder = {
    ...folder,
    move(from: string, to: string) {
      folder.write(file, '"new selection"');
      folder.move(from, to);
    },
  };
  const warn = vi.fn();

  expect(readLocalDataFile(racingFolder, file, (text) => JSON.parse(text ?? 'null'), warn)).toBe('new selection');
  expect(folder.read(file)).toBe('"new selection"');
  expect(folder.list()).toEqual([file]);
  expect(warn).not.toHaveBeenCalled();
});

test('keeps both replacements and restores the earlier one if the live file later disappears', () => {
  const folder = nodeFolder(tmp());
  const file = 'selection.json';
  folder.write(file, '{"deal":');
  const racingFolder = {
    ...folder,
    move(from: string, to: string) {
      if (from === file) folder.write(file, '"first selection"');
      folder.move(from, to);
      if (from === file) folder.write(file, '"second selection"');
    },
  };
  const warn = vi.fn();

  expect(readLocalDataFile(racingFolder, file, (text) => JSON.parse(text ?? 'null'), warn)).toBe('second selection');
  expect(folder.read(file)).toBe('"second selection"');
  const copies = folder.list().filter((name) => name !== file);
  expect(copies).toHaveLength(1);
  expect(copies[0]).toMatch(/^selection\.json\.recovered-/);
  expect(folder.read(copies[0]!)).toBe('"first selection"');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(copies[0]!));
  folder.move(file, 'peer-selection.json');
  expect(readLocalDataBytes(folder, file)?.toString()).toBe('"first selection"');
  expect(folder.read(file)).toBe('"first selection"');
  expect(folder.read('peer-selection.json')).toBe('"second selection"');
});

test('keeps the restored bytes if a peer replaces them immediately after exclusive publication', () => {
  const folder = nodeFolder(tmp());
  const file = 'selection.json';
  folder.write(file, '{"deal":');
  const competingMoves = {
    ...folder,
    move(from: string, to: string) {
      if (from === file) folder.write(file, '"first selection"');
      folder.move(from, to);
      if (from === file) folder.write(file, '"second selection"');
    },
  };
  const decode = (text: string | null): unknown => JSON.parse(text ?? 'null');
  expect(readLocalDataFile(competingMoves, file, decode, vi.fn())).toBe('second selection');
  folder.move(file, 'peer-selection.json');

  const competingPublication = {
    ...folder,
    placeWithoutReplacing(from: string, to: string) {
      folder.placeWithoutReplacing!(from, to);
      if (to === file) folder.write(file, '"third selection"');
    },
  };
  expect(readLocalDataBytes(competingPublication, file)?.toString()).toBe('"third selection"');
  expect(folder.read(file)).toBe('"third selection"');
  const copies = folder.list().filter((name) => name !== file && name !== 'peer-selection.json');
  expect(copies.map((name) => folder.read(name))).toEqual(['"first selection"']);
});

test('keeps the moved replacement if the exclusive copy cannot be flushed', () => {
  const folder = nodeFolder(tmp(), []);
  const file = 'selection.json';
  folder.write(file, '{"deal":');
  const flush = vi.spyOn(fs, 'fsyncSync');
  const racingFolder = {
    ...folder,
    move(from: string, to: string) {
      folder.write(file, '"new selection"');
      folder.move(from, to);
    },
  };
  const link = vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
    flush.mockImplementationOnce(() => { throw new Error('Could not flush the replacement'); });
    throw Object.assign(new Error('Hard links are unsupported'), { code: 'EOPNOTSUPP' });
  });
  try {
    expect(() => readLocalDataFile(racingFolder, file, (text) => JSON.parse(text ?? 'null'), vi.fn()))
      .toThrow('Could not restore the replacement');
    const copies = folder.list().filter((name) => name.startsWith(file + '.recovered-'));
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^selection\.json\.recovered-/);
    expect(folder.read(copies[0]!)).toBe('"new selection"');
    expect(folder.read(file)).toBeNull();
  } finally {
    flush.mockRestore();
    link.mockRestore();
  }
});

test.each(['ENOENT', 'ENOTDIR'])('a saved file with an unavailable parent is absent (%s)', (code) => {
  const folder = {
    readBytes() {
      throw Object.assign(new Error('No file at this path'), { code });
    },
  };
  const warn = vi.fn();
  expect(readLocalDataFile(folder, 'selection.json', (text) => text, warn)).toBeNull();
  expect(warn).not.toHaveBeenCalled();
});

test.each(['read', 'name the backup'])('puts the saved bytes back when the damage set-aside fails to %s', (step) => {
  const folder = nodeFolder(tmp());
  const file = 'selection.json';
  const original = '{"deal":';
  folder.write(file, original);
  const blocked = new Error('Storage refused the set-aside');
  const refusing = {
    ...folder,
    readBytes(name: string) {
      if (step === 'read' && name.includes('.recovered-')) throw blocked;
      return folder.readBytes!(name);
    },
    placeWithoutReplacing(from: string, to: string) {
      if (step === 'name the backup' && to.includes('.damaged-')) throw blocked;
      folder.placeWithoutReplacing!(from, to);
    },
  };
  const warn = vi.fn();
  expect(() => readLocalDataFile(refusing, file, (text) => JSON.parse(text ?? 'null'), warn)).toThrow();
  expect(readLocalDataFile(folder, file, (text) => text, warn)).toBe(original);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(blocked.message));
});

test('puts the original back if naming the damage backup succeeded but reported a failure', () => {
  const folder = nodeFolder(tmp());
  const file = 'selection.json';
  const original = '{"deal":';
  folder.write(file, original);
  const refusing = {
    ...folder,
    placeWithoutReplacing(from: string, to: string) {
      folder.placeWithoutReplacing!(from, to);
      if (to.includes('.damaged-')) throw new Error('Storage disconnected after naming the backup');
    },
  };
  const warn = vi.fn();
  expect(() => readLocalDataFile(refusing, file, (text) => JSON.parse(text ?? 'null'), warn)).toThrow();
  expect(folder.read(file)).toBe(original);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('Storage disconnected after naming the backup'));
});

test('puts the original back if the first move succeeded but reported a failure', () => {
  const folder = nodeFolder(tmp());
  const file = 'selection.json';
  const original = '{"deal":';
  folder.write(file, original);
  const refusing = {
    ...folder,
    move(from: string, to: string) {
      folder.move(from, to);
      throw new Error('Storage disconnected after the first rename');
    },
  };
  const warn = vi.fn();
  expect(() => readLocalDataFile(refusing, file, (text) => JSON.parse(text ?? 'null'), warn)).toThrow();
  expect(folder.read(file)).toBe(original);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('Storage disconnected after the first rename'));
});

test('does not move saved data when the adapter cannot restore it without replacing a peer', () => {
  const original = Buffer.from('{"deal":');
  const file = 'selection.json';
  const files = new Map([[file, original]]);
  const folder = {
    readBytes: (name: string) => files.get(name) ?? null,
    move(from: string, to: string) {
      const bytes = files.get(from);
      if (!bytes) throw new Error('The source does not exist');
      files.set(to, bytes);
      files.delete(from);
    },
  };
  expect(() => readLocalDataFile(folder, file, (text) => JSON.parse(text ?? 'null'), vi.fn())).toThrow();
  expect(files.get(file)).toEqual(original);
});

test('a busy recovery copy does not block reads after an identical damaged backup is complete', () => {
  const root = tmp();
  const folder = nodeFolder(root);
  const file = 'selection.json';
  const damaged = '{"deal":';
  folder.write(file, damaged);
  const busyFolder = {
    ...folder,
    remove() {
      throw Object.assign(new Error('Recovery copy is held open'), { code: 'EBUSY' });
    },
  };
  const decode = (text: string | null): unknown => JSON.parse(text ?? 'null');
  const warn = vi.fn();

  expect(readLocalDataFile(busyFolder, file, decode, warn)).toBeNull();
  expect(readLocalDataFile(nodeFolder(root), file, decode, warn)).toBeNull();
  const backup = folder.list().find((name) => name.startsWith(file + '.damaged-'))!;
  expect(folder.read(backup)).toBe(damaged);
  expect(warn.mock.calls.flat().join(' ')).toContain('Recovery copy is held open');
});

test('loads twice after a completed damage backup whose recovery copy is busy', () => {
  const folder = nodeFolder(tmp());
  const file = 'preferences.json';
  const damaged = '{"preferences":';
  folder.write(file, damaged);
  let busy = true;
  const locked = {
    ...folder,
    remove(name: string) {
      if (busy && name.startsWith(file + '.recovered-')) {
        busy = false;
        throw Object.assign(new Error('Recovery copy is busy'), { code: 'EBUSY' });
      }
      folder.remove!(name);
    },
  };
  const decode = (text: string | null): unknown => JSON.parse(text ?? 'null');
  const warn = vi.fn();
  expect(readLocalDataFile(locked, file, decode, warn)).toBeNull();
  expect(busy).toBe(false);
  expect(readLocalDataFile(folder, file, decode, warn)).toBeNull();
  const backup = folder.list().find((name) => name.startsWith(file + '.damaged-'));
  expect(backup && folder.read(backup)).toBe(damaged);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('Recovery copy is busy'));
});

test('an in-place write after restart cannot change the archived replacement', () => {
  const folder = nodeFolder(tmp());
  const live = 'selection.json';
  const retained = live + '.recovered-replacement-10';
  folder.write(retained, '"earlier selection"');

  expect(readLocalDataBytes(folder, live)?.toString()).toBe('"earlier selection"');
  fs.writeFileSync(folder.pathOf!(live), '"edited in place"');
  expect(folder.read(live)).toBe('"edited in place"');
  expect(folder.read(live + '.restored-replacement-10')).toBe('"earlier selection"');
});

test('an in-place write cannot change a damaged slot snapshot', () => {
  const folder = nodeFolder(tmp());
  const live = 'preferences.json';
  const original = '{ "drafts": false }';
  folder.write(live, original);
  retainLocalData(folder, live, Buffer.from(original), new Error('Unreadable drafts'));

  fs.writeFileSync(folder.pathOf!(live), '{ "drafts": {} }');
  const copies = folder.list().filter((name) => name.startsWith(live + '.damaged-'));
  expect(copies.map((name) => folder.read(name))).toEqual([original]);
});

test('an in-place write cannot change a concurrent replacement retained during claim cleanup', () => {
  const folder = nodeFolder(tmp());
  const live = folder.pathOf!('export.xlsx');
  fs.writeFileSync(live, 'peer edit', { mode: 0o600 });
  const claim = fs.lstatSync(live, { bigint: true });
  const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
  try {
    isolateClaim(live, claim, (bytes) => bytes.toString() === 'failed copy');
    expect(fs.readFileSync(live, 'utf8')).toBe('peer edit');
    if (process.platform !== 'win32') expect.soft(fs.statSync(live).mode & 0o777).toBe(0o600);
    fs.writeFileSync(live, 'next edit');
    const [recovery] = folder.list().filter((name) => name.startsWith('~punchlist-recovery-'));
    expect(folder.read(recovery + '/captured.xlsx')).toBe('peer edit');
  } finally {
    warning.mockRestore();
  }
});

test('sets aside invalid UTF-8 instead of rewriting it as replacement characters', () => {
  const folder = nodeFolder(tmp());
  const file = 'preferences.json';
  const bytes = Buffer.concat([Buffer.from('{"unrelated":"A'), Buffer.from([0xc3]), Buffer.from('B"}')]);
  fs.writeFileSync(folder.pathOf!(file), bytes);
  const decode = (text: string | null): unknown => JSON.parse(text ?? '{}');

  expect.soft(readLocalDataFile(folder, file, decode, vi.fn())).toEqual({});
  const backups = folder.list().filter((name) => name.startsWith(file + '.damaged-'));
  expect(backups.map((name) => folder.readBytes!(name))).toEqual([bytes]);
});
