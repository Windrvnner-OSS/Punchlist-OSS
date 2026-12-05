import { describe, expect, test } from 'vitest';
import { resultValue } from '../../src/domain/result';
import { createFileGrants, type FileStageReply } from '../../src/host/fileGrants';

function fileGrant(reply: FileStageReply) {
  if (!('fileGrant' in reply)) throw new Error('Expected a file grant');
  return reply.fileGrant;
}

describe('file grants', () => {
  test('takes a copied file once with repeatable reads', async () => {
    const grants = createFileGrants();
    const bytes = Uint8Array.of(1, 2, 3);
    const grant = fileGrant(resultValue(grants.stage({ name: 'Q&A été.xlsx', bytes })));
    bytes.fill(0);
    const file = resultValue(grants.take(grant));
    expect(file.name).toBe('Q&A été.xlsx');
    const first = new Uint8Array(await file.arrayBuffer());
    expect([...first]).toEqual([1, 2, 3]);
    first.fill(0);
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3]);
    expect(grants.take(grant).ok).toBe(false);
  });

  test('copies chunks in order and grants the complete file only on the last chunk', async () => {
    const grants = createFileGrants();
    const name = 'room.pdf';
    const bytes = Uint8Array.of(1, 2);
    expect(resultValue(grants.stage({ name, bytes, last: false }))).toEqual({ received: 2 });
    bytes.fill(0);
    expect(resultValue(grants.stage({ name, bytes: Uint8Array.of(3), last: false }))).toEqual({ received: 3 });
    const result = resultValue(grants.stage({ name, bytes: Uint8Array.of(4) }));
    expect(result).toMatchObject({ fileGrant: expect.any(String) });
    const file = resultValue(grants.take(fileGrant(result)));
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3, 4]);
  });

  test('a chunk with a different name drops the partial file', () => {
    const grants = createFileGrants();
    const file = { name: 'room.pdf', bytes: Uint8Array.of(1) };
    grants.stage({ ...file, last: false });
    expect(grants.stage({ ...file, name: 'different.pdf' }).ok).toBe(false);
    expect(resultValue(grants.stage({ ...file, last: false }))).toEqual({ received: 1 });
  });

  test('clearing drops incomplete staging', () => {
    const grants = createFileGrants();
    const file = { name: 'room.pdf', bytes: Uint8Array.of(1) };
    grants.stage({ ...file, last: false });
    grants.clear();
    expect(resultValue(grants.stage({ ...file, last: false }))).toEqual({ received: 1 });
  });

  test('restaging replaces the pending grant and an unknown grant does not consume it', () => {
    const grants = createFileGrants();
    const file = { name: 'empty.pdf', bytes: new Uint8Array() };
    const old = fileGrant(resultValue(grants.stage(file)));
    const current = fileGrant(resultValue(grants.stage(file)));
    expect(grants.take(old).ok).toBe(false);
    expect(grants.take(current).ok).toBe(true);
  });

  test.each(['', 'dir/file.pdf', 'dir\\file.pdf', 'C:file.pdf', '.', '..'])('rejects name %j', (name) => {
    expect(createFileGrants().stage({ name, bytes: new Uint8Array() }).ok).toBe(false);
  });

  test('clearing drops the pending grant', () => {
    const grants = createFileGrants();
    const grant = fileGrant(resultValue(grants.stage({ name: 'empty.pdf', bytes: new Uint8Array() })));
    grants.clear();
    expect(grants.take(grant).ok).toBe(false);
  });

  test('only one concurrent take succeeds', async () => {
    const grants = createFileGrants();
    const grant = fileGrant(resultValue(grants.stage({ name: 'empty.pdf', bytes: new Uint8Array() })));
    const results = await Promise.all([0, 1].map(async () => grants.take(grant)));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });
});
