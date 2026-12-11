import { processDeadlines } from '../setup/processDeadlines';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { beginSha256, sha256 } from '../../src/domain/sha256';

vi.setConfig(processDeadlines('testTimeout'));

const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

it('pins SHA-256 hex, raw bytes, and both base64 formats before and after truncation', () => {
  expect(sha256('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  expect(sha256(Uint8Array.of(0, 128, 255))).toBe('5240672d7b51756b829ad0ef8d9468b7a078afa2f410484fd3892dab47becb72');
  expect(sha256('abc')).toBe(abc);
  expect(sha256('abc', 'hex', 24)).toBe('ba7816bf8f01cfea414140de');
  expect(sha256('abc', 'raw')).toEqual(new Uint8Array(Buffer.from(abc, 'hex')));
  expect(sha256('abc', 'raw', 2)).toEqual(Uint8Array.of(0xba, 0x78));
  expect(sha256('abc', 'base64')).toBe('ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=');
  expect(sha256('abc', 'base64url')).toBe('ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0');
  expect(sha256('abc', 'base64', 12)).toBe('ungWv48Bz+pB');
  expect(sha256('abc', 'base64url', 12)).toBe('ungWv48Bz-pB');
});

it('hashes 512 offset views, including padding boundaries, and consumes reused chunks immediately', () => {
  const scratch = new Uint8Array(65);
  // Consecutive lengths include 55/56, 63/64, and 119/120.
  for (let length = 0; length < 512; length++) {
    const bytes = Uint8Array.from({ length: length + 5 }, (_, index) => (index * 37 + length) % 256);
    const view = bytes.subarray(3, 3 + length);
    const expected = createHash('sha256').update(view).digest('hex');
    const hash = beginSha256();
    for (let offset = 0; offset < view.length; offset += 63) {
      const chunk = view.subarray(offset, offset + 63);
      scratch.set(chunk, 1);
      hash.update(scratch.subarray(1, 1 + chunk.length));
      scratch.fill(0);
    }
    expect(sha256(view)).toBe(expected);
    expect(hash.digest()).toBe(expected);
  }
});

it('preserves UTF-8 text across 300 variants without normalizing contents', () => {
  const variants = ['é', 'e\u0301', '😃', '\0', '\ud800', '\udc00', '\r\n', '\n', 'A  b', 'a b'];
  for (let index = 0; index < 300; index++) {
    const text = ` ${index}${variants[index % variants.length]} `;
    expect(sha256(text)).toBe(createHash('sha256').update(text).digest('hex'));
  }
});

it('streams past 512 MiB without collecting the input', () => {
  const bytes = Buffer.alloc(1024 * 1024, 0xa5);
  const expected = createHash('sha256');
  const actual = beginSha256();
  for (let index = 0; index < 513; index++) {
    expected.update(bytes);
    actual.update(bytes);
  }
  expect(actual.digest()).toBe(expected.digest('hex'));
});
