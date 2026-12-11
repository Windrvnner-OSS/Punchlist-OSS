// @vitest-environment node
// Unpacking a zip package stops at a size, so one that unpacks to far more than it weighs cannot fill memory.
import { describe, it, expect, vi } from 'vitest';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { deflatedZip } from './zipFixture';
import {
  UnzipTooLarge, endOfDirectory, inflateWithin, partText, readZip, unzipLimitBytes, writeZip,
} from '../../src/backend/zipParts';
import { unzip } from '../../src/backend/officeText';
import { UnsupportedZipMethod } from '../../src/backend/officeZipMember';

it('measures the default unpacking limit in bytes and reports it in MiB', () => {
  const limit = unzipLimitBytes();
  expect(limit).toBe(100 * 1_048_576);
  expect(new UnzipTooLarge(limit).message).toContain('100 MiB');
});

describe('inflateWithin', () => {
  const packed = deflateRawSync(Buffer.alloc(1000, 'a'));

  it('returns output of exactly the limit', () => {
    expect(inflateWithin(packed, 1000).length).toBe(1000);
  });

  it('throws UnzipTooLarge for one byte over', () => {
    expect(() => inflateWithin(packed, 999)).toThrow(UnzipTooLarge);
  });

  it('leaves a corrupt stream as its own error', () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    let code: string | undefined;
    try {
      inflateRawSync(bytes);
    } catch (error) {
      code = (error as NodeJS.ErrnoException).code;
    }
    expect(code).toBe('Z_DATA_ERROR');
    const corrupt = () => inflateWithin(bytes, 1000);
    expect(corrupt).toThrow(expect.objectContaining({ code }));
    expect(corrupt).not.toThrow(UnzipTooLarge);
  });
});

describe('partText', () => {
  it('stops at a part that unpacks past the limit', () => {
    const zip = readZip(deflatedZip({ 'a.xml': Buffer.alloc(500, 'a') }));
    expect(partText(zip, 'a.xml', 500)?.length).toBe(500);
    expect(() => partText(zip, 'a.xml', 499)).toThrow(UnzipTooLarge);
  });
});

it.each([false, true])('reads a selected member (stored: %s)', (stored) => {
  const bytes = deflatedZip({ 'a.xml': Buffer.from('<a/>') }, stored);
  expect(partText(readZip(bytes), 'a.xml', 4)).toBe('<a/>');
  expect(unzip(bytes, () => true, 4).get('a.xml')?.toString()).toBe('<a/>');
});

it('rejects an unsupported selected member with its method and name', () => {
  const zip = readZip(deflatedZip({ 'a.xml': Buffer.from('<a/>') }, true));
  zip.entries[0].method = 99;
  const error = { method: 99, member: 'a.xml', message: 'Unsupported ZIP method 99 for member a.xml' };
  expect(() => partText(zip, 'a.xml')).toThrow(UnsupportedZipMethod);
  expect(() => partText(zip, 'a.xml')).toThrow(expect.objectContaining(error));
  expect(() => unzip(writeZip(zip), () => true)).toThrow(expect.objectContaining(error));
});

it('rejects nonempty deflated output when no room remains', () => {
  const zip = readZip(deflatedZip({ 'a.xml': Buffer.from('a') }));
  expect(() => partText(zip, 'a.xml', 0)).toThrow(UnzipTooLarge);
});

describe('partText on a stored (uncompressed) part', () => {
  it('stops at the limit as it does for a deflated one', () => {
    const zip = readZip(deflatedZip({ 'a.xml': Buffer.alloc(1, 'a') }));
    Object.assign(zip.entries[0], { method: 0, data: new Uint8Array(501) });
    expect(partText(zip, 'a.xml', 501)?.length).toBe(501);
    expect(() => partText(zip, 'a.xml', 500)).toThrow(UnzipTooLarge);
  });
});

describe('unzip', () => {
  const two = deflatedZip({ 'a.xml': Buffer.alloc(60, 'a'), 'b.xml': Buffer.alloc(60, 'a') });
  const every = () => true;

  it('counts every wanted part against one limit', () => {
    expect(() => unzip(two, every, 100)).toThrow(UnzipTooLarge);
    expect(unzip(two, every, 120).size).toBe(2);
  });

  it('names a part that comes after the limit is used up exactly, not a RangeError', () => {
    const full = deflatedZip({ 'a.xml': Buffer.alloc(100, 'a'), 'b.xml': Buffer.alloc(10, 'a') });
    expect(() => unzip(full, every, 100)).toThrow(UnzipTooLarge);
  });

  it('refuses a stored part over the limit before copying it', () => {
    const stored = deflatedZip({ 'a.xml': Buffer.alloc(501, 'a') }, true);
    const copy = vi.spyOn(Buffer, 'from');
    try {
      expect(() => unzip(stored, every, 500)).toThrow(UnzipTooLarge);
      const copied = copy.mock.calls.map(([source]) => (source as { length?: number }).length ?? 0);
      expect(Math.max(0, ...copied.filter((length) => length < stored.length))).toBeLessThan(501);
    } finally {
      copy.mockRestore();
    }
  });

  it('does not unpack a part it was not asked for', () => {
    expect(unzip(two, (name) => name === 'a.xml', 100).size).toBe(1);
  });
});

describe('endOfDirectory', () => {
  const two = deflatedZip({ 'a.xml': Buffer.alloc(60, 'a'), 'b.xml': Buffer.alloc(40, 'a') });

  it('finds the real end record when the zip comment holds a fake marker', () => {
    const marker = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
    const comment = Buffer.concat([Buffer.alloc(30, 'x'), marker, Buffer.alloc(30, 'y')]);
    const tricked = Buffer.concat([Buffer.from(two), comment]);
    tricked.writeUInt16LE(comment.length, two.length - 2);
    expect(endOfDirectory(tricked)).toBe(two.length - 22);
    expect(readZip(tricked).entries.length).toBe(2);
  });

  it('finds none in bytes that are not a zip', () => {
    expect(endOfDirectory(Buffer.from('Tenor,Margin\n'.repeat(5)))).toBe(-1);
  });
});
