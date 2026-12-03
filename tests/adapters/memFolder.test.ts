import { expect, it } from 'vitest';
import { memFolder } from './memFolder';

it('reads a missing file as null and its size as -1', () => {
  const folder = memFolder();
  expect(folder.read('none')).toBeNull();
  expect(folder.size('none')).toBe(-1);
});

it('appends, replaces, lists and removes files, and removing a missing file is not an error', () => {
  const folder = memFolder();
  folder.append('log', 'a');
  folder.append('log', 'b');
  folder.write('other', 'x');
  expect(folder.read('log')).toBe('ab');
  expect(folder.list().sort()).toEqual(['log', 'other']);
  folder.write('log', 'c');
  expect(folder.read('log')).toBe('c');
  folder.remove('log');
  folder.remove('log');
  expect(folder.list()).toEqual(['other']);
});

it('moves a file and refuses to move one that is not there', () => {
  const folder = memFolder();
  folder.write('from', 'text');
  folder.move('from', 'to');
  expect(folder.list()).toEqual(['to']);
  expect(() => folder.move('from', 'again')).toThrow(expect.objectContaining({ code: 'ENOENT' }));
});

it('claims a name once, as an exclusive create does', () => {
  const folder = memFolder();
  folder.createExclusive('lock');
  expect(() => folder.createExclusive('lock')).toThrow(expect.objectContaining({ code: 'EEXIST' }));
});

it('reports when a file was last written', () => {
  const folder = memFolder();
  const before = Date.now();
  folder.write('part', 'text');
  expect(folder.modifiedAt('part')).toBeGreaterThanOrEqual(before);
});

it('gives each write its own time, so two writes in one millisecond are told apart', () => {
  const folder = memFolder();
  folder.write('part', 'same');
  const first = folder.modifiedAt('part');
  folder.write('part', 'same');
  expect(folder.modifiedAt('part')).toBeGreaterThan(first);
});
