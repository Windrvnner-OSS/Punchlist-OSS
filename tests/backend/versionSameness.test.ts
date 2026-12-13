import { describe, expect, it } from 'vitest';
import { sameVersion } from '../../src/backend/changeLogHeads';
import { fileScopeOf } from '../../src/backend/logRepository';
import type { Ver } from '../../src/backend/changeLines';

const version = (data: unknown, del?: true) =>
  ({ ver: 'v', base: [], data, ...(del ? { del } : {}) }) as unknown as Ver;

/** #2275: one rule says two versions are the same, and one names the file scope of a deal */
describe('sameVersion', () => {
  it('counts two deletions, and two writes of the same content, as the same', () => {
    expect(sameVersion(version(null, true), version({ a: 1 }, true))).toBe(true);
    expect(sameVersion(version({ a: 1 }), version({ a: 1 }))).toBe(true);
  });

  it('keeps a deletion apart from a write, and different content apart', () => {
    expect(sameVersion(version({ a: 1 }, true), version({ a: 1 }))).toBe(false);
    expect(sameVersion(version({ a: 1 }), version({ a: 2 }))).toBe(false);
  });
});

describe('fileScopeOf', () => {
  it('names the deal when its id can go in a file name, else the shared scope', () => {
    expect(fileScopeOf('d1_x')).toBe('d1_x');
    expect(fileScopeOf('d-1')).toBe('_');
    expect(fileScopeOf('_d')).toBe('_');
  });
});
