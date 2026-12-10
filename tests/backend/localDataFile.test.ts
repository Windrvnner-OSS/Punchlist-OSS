import fs from 'node:fs';
import { expect, test, vi } from 'vitest';
import { readLocalDataFile } from '../../src/backend/localDataFile';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { tmp } from './docsKit';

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

test('keeps both replacements when a peer recreates the live file before restoration', () => {
  const folder = nodeFolder(tmp());
  const file = 'selection.json';
  folder.write(file, '{"deal":');
  const racingFolder = {
    ...folder,
    move(from: string, to: string) {
      folder.write(file, '"first selection"');
      folder.move(from, to);
      folder.write(file, '"second selection"');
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
      flush.mockImplementationOnce(() => { throw new Error('Could not flush the replacement'); });
    },
  };
  const link = vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('Hard links are unsupported'), { code: 'EOPNOTSUPP' });
  });
  try {
    expect(() => readLocalDataFile(racingFolder, file, (text) => JSON.parse(text ?? 'null'), vi.fn()))
      .toThrow('Could not restore the replacement');
    const names = folder.list();
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^selection\.json\.recovered-/);
    expect(folder.read(names[0]!)).toBe('"new selection"');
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
