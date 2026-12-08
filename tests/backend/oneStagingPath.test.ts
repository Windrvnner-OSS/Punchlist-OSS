// Every working folder the app makes is named so that the start-up sweep can find it when its process is gone.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.join(__dirname, '..', '..', 'src');
/** the helper itself, and the converter whose child-process work is its own change (it names its own folders) */
const ALLOWED = new Set(['backend/temporaryFile.mjs', 'backend/libreOfficeConverter.ts']);

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'ui' ? [] : sources(at);
    return /\.(ts|mjs)$/.test(entry.name) ? [at] : [];
  });
}

const read = (file: string) => fs.readFileSync(path.join(SRC, file), 'utf8');

describe("the code that writes the app's own files", () => {
  it('makes working folders only through makeStagingFolder', () => {
    const raw = sources(SRC)
      .map((file) => path.relative(SRC, file).split(path.sep).join('/'))
      .filter((file) => !ALLOWED.has(file))
      .filter((file) => /\bmkdtemp(Sync)?\(/.test(read(file)));
    expect(raw).toEqual([]);
  });

  it('writes a copy of a data room file only under a working name', () => {
    expect(read('backend/roomFileCopy.ts')).not.toMatch(/createWriteStream\(local\)/);
  });
});
