import { describe, expect, test } from 'vitest';
import { resultValue } from '../../src/domain/result';
import { createFileGrants } from '../../src/host/fileGrants';

describe('file grants', () => {
  test('takes a copied file once with repeatable reads', async () => {
    const grants = createFileGrants();
    const bytes = Uint8Array.of(1, 2, 3);
    const grant = resultValue(grants.stage({ name: 'Q&A été.xlsx', bytes }));
    bytes.fill(0);
    const file = resultValue(grants.take(grant));
    expect(file.name).toBe('Q&A été.xlsx');
    const first = new Uint8Array(await file.arrayBuffer());
    expect([...first]).toEqual([1, 2, 3]);
    first.fill(0);
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3]);
    expect(grants.take(grant).ok).toBe(false);
  });

  test('restaging replaces the pending grant and an unknown grant does not consume it', () => {
    const grants = createFileGrants();
    const file = { name: 'empty.pdf', bytes: new Uint8Array() };
    const old = resultValue(grants.stage(file));
    const current = resultValue(grants.stage(file));
    expect(grants.take(old).ok).toBe(false);
    expect(grants.take(current).ok).toBe(true);
  });

  test.each(['', 'dir/file.pdf', 'dir\\file.pdf', 'C:file.pdf', '.', '..'])('rejects name %j', (name) => {
    expect(createFileGrants().stage({ name, bytes: new Uint8Array() }).ok).toBe(false);
  });

  test('clearing drops the pending grant', () => {
    const grants = createFileGrants();
    const grant = resultValue(grants.stage({ name: 'empty.pdf', bytes: new Uint8Array() }));
    grants.clear();
    expect(grants.take(grant).ok).toBe(false);
  });

  test('only one concurrent take succeeds', async () => {
    const grants = createFileGrants();
    const grant = resultValue(grants.stage({ name: 'empty.pdf', bytes: new Uint8Array() }));
    const results = await Promise.all([0, 1].map(async () => grants.take(grant)));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });
});
