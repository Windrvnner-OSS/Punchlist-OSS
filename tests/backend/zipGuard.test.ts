// @vitest-environment node
// Unpacking a zip package stops at a size, so one that unpacks to far more than it weighs cannot fill memory.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { deflatedZip } from './zipFixture';
import {
  UnzipTooLarge, assertUnzipsWithin, declaredUnzippedBytes, inflateWithin, partText, readZip,
} from '../../src/backend/zipParts';
import { unzip } from '../../src/backend/officeText';

describe('inflateWithin', () => {
  const packed = deflateRawSync(Buffer.alloc(1000, 'a'));

  it('returns output of exactly the limit', () => {
    expect(inflateWithin(packed, 1000).length).toBe(1000);
  });

  it('throws UnzipTooLarge for one byte over', () => {
    expect(() => inflateWithin(packed, 999)).toThrow(UnzipTooLarge);
  });

  it('leaves a corrupt stream as its own error', () => {
    const corrupt = () => inflateWithin(new Uint8Array([1, 2, 3, 4, 5]), 1000);
    expect(corrupt).toThrow();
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

describe('assertUnzipsWithin', () => {
  const written = (bytes: Uint8Array | string) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zip-guard-')), 'in.docx');
    fs.writeFileSync(file, bytes);
    return file;
  };
  const two = deflatedZip({ 'a.xml': Buffer.alloc(60, 'a'), 'b.xml': Buffer.alloc(40, 'a') });

  it('adds up the sizes the zip declares for its parts', () => {
    expect(declaredUnzippedBytes(written(two))).toBe(100);
  });

  it('passes a package of exactly the limit and refuses one byte over', () => {
    expect(() => assertUnzipsWithin(written(two), 100)).not.toThrow();
    expect(() => assertUnzipsWithin(written(two), 99)).toThrow(UnzipTooLarge);
  });

  it('leaves a file that is not a zip (an old .doc, a CSV) to its reader', () => {
    expect(declaredUnzippedBytes(written('Tenor,Margin\n'))).toBeNull();
    expect(() => assertUnzipsWithin(written('Tenor,Margin\n'), 1)).not.toThrow();
  });

  it('finds the real end of the directory when the zip comment holds a fake marker', () => {
    const marker = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
    const comment = Buffer.concat([Buffer.alloc(30, 'x'), marker, Buffer.alloc(30, 'y')]);
    const tricked = Buffer.concat([Buffer.from(two), comment]);
    tricked.writeUInt16LE(comment.length, two.length - 2);
    expect(declaredUnzippedBytes(written(tricked))).toBe(100);
  });

  it('counts a directory that starts past 4 GB (ZIP64) as over any limit', () => {
    const big = Buffer.from(two);
    big.writeUInt32LE(0xffffffff, big.length - 22 + 16);
    expect(() => assertUnzipsWithin(written(big), 1024 * 1024 * 1000)).toThrow(UnzipTooLarge);
  });

  it('does not allocate a directory the file is too short to hold', () => {
    const lying = Buffer.from(two);
    lying.writeUInt32LE(0xfffffff0, lying.length - 22 + 12);
    const file = written(lying);
    const alloc = vi.spyOn(Buffer, 'alloc');
    try {
      expect(declaredUnzippedBytes(file)).toBeNull();
      expect(Math.max(0, ...alloc.mock.calls.map(([size]) => size))).toBeLessThan(1_000_000);
    } finally {
      alloc.mockRestore();
    }
  });

  it('counts a part that declares 4 GB or more (ZIP64) as over any limit', () => {
    const big = Buffer.from(two);
    const directory = big.readUInt32LE(big.length - 22 + 16);
    big.writeUInt32LE(0xffffffff, directory + 24);
    expect(() => assertUnzipsWithin(written(big), 1024 * 1024 * 1000)).toThrow(UnzipTooLarge);
  });
});
