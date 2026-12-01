// @vitest-environment node
// Unpacking a zip package stops at a size, so one that unpacks to far more than it weighs cannot fill memory.
import { describe, it, expect } from 'vitest';
import { deflateRawSync } from 'node:zlib';
import { deflatedZip } from './zipFixture';
import { UnzipTooLarge, inflateWithin, partText, readZip } from '../../src/backend/zipParts';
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

  it('does not unpack a part it was not asked for', () => {
    expect(unzip(two, (name) => name === 'a.xml', 100).size).toBe(1);
  });
});
