import { expect, it, vi } from 'vitest';
import { numberedLog } from '../../src/backend/numberedLog';
import { memoryFolder } from '../adapters/memoryFolder';

it('lists the generations once for repeated appends until rotation is due', () => {
  const folder = memoryFolder();
  const list = vi.spyOn(folder, 'list');
  const log = numberedLog(folder, 'entries', () => 40);
  for (let index = 0; index < 6; index++) log.append('é\n');
  expect(list).toHaveBeenCalledTimes(1);
  for (let index = 0; index < 4; index++) log.append('é\n');
  expect(list).toHaveBeenCalledTimes(2);
  expect(folder.read('entries.1.jsonl')).toBe('é\n'.repeat(6));
  expect(folder.read('entries.2.jsonl')).toBe('é\n'.repeat(4));
});

it('refreshes the generation size after an append writes bytes and then fails', () => {
  const folder = memoryFolder();
  const append = vi.spyOn(folder, 'append');
  const list = vi.spyOn(folder, 'list');
  const log = numberedLog(folder, 'entries', () => 12);
  log.append('aa\n');
  append.mockImplementationOnce((name) => {
    folder.files.set(name, 'aa\nbb');
    throw new Error('Partial write');
  });
  expect(() => log.append('bb\n')).toThrow('Partial write');
  log.append('cc\n');
  expect(list).toHaveBeenCalledTimes(2);
  expect(folder.read('entries.2.jsonl')).toBe('cc\n');
});
