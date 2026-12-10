import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { convertedOnce } from '../../src/backend/convertedOnce';
import { listingPrint } from '../../src/backend/roomListing';
import { docsHash } from '../../src/backend/rounds';
import { publishedName, sealSave } from '../../src/backend/sealedSave';
import { VerifiedSaveCache } from '../../src/backend/verifiedSaveCache';

const hex = (input: Uint8Array | string) => createHash('sha256').update(input).digest('hex');

it('shares conversions for equal bytes only within the same kind', async () => {
  const convert = convertedOnce<string>(512);
  for (let index = 0; index < 256; index++) {
    const bytes = Uint8Array.of(0, index, 255);
    const workbook = convert(bytes, 'workbook', async () => `sheet ${index}`);
    expect(convert(bytes.slice(), 'workbook', async () => 'unexpected')).toBe(workbook);
    expect(await convert(bytes, 'preview', async () => `page ${index}`)).toBe(`page ${index}`);
    expect(await workbook).toBe(`sheet ${index}`);
  }
});

it('keeps room listing order and sorts only the round document stamp', () => {
  const files = Array.from({ length: 256 }, (_, index) => ({
    rel: `Café  ${index}.pdf`, size: index, mtimeMs: 4, ctimeMs: 8, ino: 12,
    birthtimeMs: index % 2 ? 16 : undefined,
  }));
  const rows = files.map((file) => `${file.rel}\0${file.size}:4:8:12\0${file.birthtimeMs ?? 0}`);
  expect(listingPrint(files)).toBe(hex(rows.join('\n')).slice(0, 32));
  expect(listingPrint([...files].reverse())).toBe(hex([...rows].reverse().join('\n')).slice(0, 32));
  const ids = files.map((file) => file.rel);
  const expected = hex([...ids].sort().join(',')).slice(0, 16);
  expect(docsHash(ids)).toBe(expected);
  expect(docsHash([...ids].reverse())).toBe(expected);
});

it('keeps exact payload and sealed-file digests in published and cached filenames', () => {
  const binding = 'Café  folder';
  const names: string[] = [];
  const cache = new VerifiedSaveCache({
    list: () => [],
    readPublishedBytes: () => null,
    publishExclusiveBytes: (name) => { names.push(name); },
  }, binding);
  for (let index = 0; index < 256; index++) {
    const payload = Buffer.from(` Café  ${index}\r\n`);
    const id = `save-${index}`;
    const save = sealSave('journal', binding, id, [index], payload);
    const sealedDigest = hex(save.bytes);
    expect(save.digest).toBe(hex(payload));
    expect(publishedName(save)).toBe(`journal.${id}.${sealedDigest}.sealed`);
    cache.keep(save);
    expect(names[index]).toBe(`verified-save.${hex(binding)}.${sealedDigest}`);
  }
});
