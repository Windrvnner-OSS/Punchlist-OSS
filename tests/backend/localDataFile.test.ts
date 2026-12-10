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
