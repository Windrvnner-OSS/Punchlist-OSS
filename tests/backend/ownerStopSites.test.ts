// @vitest-environment node
// #2009: who owns work is decided only where a command's own code asks (`ownerStop`); watchers and merges never do.
// This lists the files that ask, so a new reader of the ambient stop has to be added here, and thought about, first.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const full = path.join(dir, name);
  return statSync(full).isDirectory() ? walk(full) : [full];
});

it('only the command code that waits on shared work reads its owner from the ambient stop', () => {
  const asking = walk('src')
    .filter((file) => /\.tsx?$/.test(file) && /\bownerStop\(/.test(readFileSync(file, 'utf8')))
    .map((file) => file.split(path.sep).join('/'))
    .sort();
  expect(asking).toEqual([
    'src/app/sharedRead.ts',
    'src/backend/ai.ts',
    'src/backend/checkOwnership.ts',
    'src/backend/workOwners.ts',
  ]);
});
