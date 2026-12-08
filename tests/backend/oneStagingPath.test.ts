// Every working folder the app makes is named so that the start-up sweep can find it when its process is gone.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs'; import path from 'node:path';

const SRC = path.join(__dirname, '..', '..', 'src');
/** the helper itself, and the converter whose child-process work is its own change (it still names its own folders) */
const ALLOWED = new Set(['backend/temporaryFile.mjs', 'backend/libreOfficeConverter.ts']);

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'ui' ? [] : sources(at);
    return /\.(ts|mjs)$/.test(entry.name) ? [at] : [];
  });
}

describe('the code that writes the app\'s own files', () => {
  it('makes working folders only through makeStagingFolder', () => {
    const raw = sources(SRC).map((file) => path.relative(SRC, file).split(path.sep).join('/'))
      .filter((file) => !ALLOWED.has(file))
      .filter((file) => /\bmkdtemp(Sync)?\(/.test(fs.readFileSync(path.join(SRC, file), 'utf8')));
    expect(raw).toEqual([]);
  });
  it('writes a copy of a data room file only under a working name', () => {
    expect(fs.readFileSync(path.join(SRC, 'backend', 'roomFileCopy.ts'), 'utf8')).not.toMatch(/createWriteStream\(local\)/);
  });
});
