import { expect, test } from 'vitest';
import { Mem } from './memRepo';

test('each file edit advances its stamp without changing another file stamp', () => {
  const mem = new Mem();
  expect(mem).toHaveProperty('modifiedAt', expect.any(Function));
  mem.write('other', 'keep');
  const otherStamp = mem.modifiedAt('other');
  const edits = [
    () => mem.write('file', 'a'),
    () => mem.append('file', 'b'),
    () => mem.files.set('file', 'cd'),
    () => mem.files.set('file', 'cd'),
  ];
  let previous = mem.modifiedAt('file');
  for (const edit of edits) {
    edit();
    const current = mem.modifiedAt('file');
    expect(current).toBeGreaterThan(previous);
    expect(mem.modifiedAt('other')).toBe(otherStamp);
    previous = current;
  }
});

test('deletion and clearing never reset the stamps of recreated files', () => {
  const mem = new Mem();
  expect(mem).toHaveProperty('modifiedAt', expect.any(Function));
  mem.write('first', 'same');
  mem.write('second', 'same');
  const firstStamp = mem.modifiedAt('first');
  const secondStamp = mem.modifiedAt('second');
  mem.files.delete('first');
  expect(mem.modifiedAt('second')).toBe(secondStamp);
  mem.write('first', 'same');
  const recreatedStamp = mem.modifiedAt('first');
  expect(recreatedStamp).toBeGreaterThan(firstStamp);
  mem.files.clear();
  mem.write('second', 'same');
  mem.write('first', 'same');
  expect(mem.modifiedAt('second')).toBeGreaterThan(secondStamp);
  expect(mem.modifiedAt('first')).toBeGreaterThan(recreatedStamp);
});
