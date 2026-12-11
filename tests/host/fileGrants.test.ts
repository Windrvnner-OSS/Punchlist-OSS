import { expectOk } from '../expectOk';
import { createHash } from 'node:crypto';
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
    expect(grants.take(grant)).toMatchObject({
      ok: false, error: { kind: 'notFound', recordId: undefined, message: 'Unknown or spent file grant' },
    });
  });

  test('copies chunks in order and grants the complete file only on the last chunk', async () => {
    const grants = createFileGrants();
    const name = 'room.pdf';
    const bytes = Uint8Array.of(1, 2);
    expect(resultValue(grants.stage({ name, bytes, offset: 0, last: false }))).toEqual({ received: 2 });
    bytes.fill(0);
    const third = grants.stage({ name, bytes: Uint8Array.of(3), offset: 2, last: false });
    expect(resultValue(third)).toEqual({ received: 3 });
    const result = resultValue(grants.stage({ name, bytes: Uint8Array.of(4), offset: 3 }));
    expect(result).toMatchObject({ fileGrant: expect.any(String) });
    const file = resultValue(grants.take(fileGrant(result)));
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3, 4]);
  });

  test('allows 32 MiB of decoded bytes per chunk rather than per file', () => {
    const grants = createFileGrants();
    const name = 'large.pdf';
    const boundary = 32 * 1024 * 1024;
    const bytes = new Uint8Array(boundary + 1);
    expect(grants.stage({ name, bytes })).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    expect(resultValue(grants.stage({ name, bytes: bytes.subarray(0, boundary), last: false })))
      .toEqual({ received: boundary });
    const final = grants.stage({ name, bytes: bytes.subarray(boundary), offset: boundary });
    expect(resultValue(final)).toMatchObject({ fileGrant: expect.any(String) });
  });

  test('a chunk with a different name drops the partial file', () => {
    const grants = createFileGrants();
    const file = { name: 'room.pdf', bytes: Uint8Array.of(1) };
    grants.stage({ ...file, last: false });
    expect(grants.stage({ ...file, name: 'different.pdf', offset: 1 }).ok).toBe(false);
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
    expectOk(grants.take(current));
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

  const part = (...values: number[]) => Uint8Array.from(values);

  test('a chunk must continue exactly where the staged file stopped', () => {
    const grants = createFileGrants();
    expectOk(grants.stage({ name: 'a.pdf', bytes: part(1, 2), offset: 0, last: false }));
    expect(grants.stage({ name: 'a.pdf', bytes: part(3), offset: 1, last: true }).ok).toBe(false);
    // The refusal dropped the staging, so even the right offset has nothing to continue.
    expect(grants.stage({ name: 'a.pdf', bytes: part(3), offset: 2, last: true }).ok).toBe(false);
  });

  test('a last chunk with no staged start gets no grant (a truncated file)', () => {
    const grants = createFileGrants();
    expect(grants.stage({ name: 'a.pdf', bytes: part(9), offset: 4, last: true }).ok).toBe(false);
  });

  test('offset 0 discards a leftover partial upload of the same name', async () => {
    const grants = createFileGrants();
    grants.stage({ name: 'a.pdf', bytes: part(1, 1, 1), offset: 0, last: false });
    const grant = fileGrant(resultValue(grants.stage({ name: 'a.pdf', bytes: part(7, 8) })));
    const file = resultValue(grants.take(grant));
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([7, 8]);
  });

  test('chunks in order assemble one exact file', async () => {
    const grants = createFileGrants();
    expect(resultValue(grants.stage({ name: 'a.pdf', bytes: part(1, 2), offset: 0, last: false })))
      .toEqual({ received: 2 });
    const grant = fileGrant(resultValue(grants.stage({ name: 'a.pdf', bytes: part(3, 4), offset: 2, last: true })));
    const file = resultValue(grants.take(grant));
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3, 4]);
  });
});

test('hashes all 256 staged chunks in order, including a short final chunk', () => {
  const grants = createFileGrants();
  const expected = createHash('sha256');
  const name = 'room.pdf';
  let offset = 0;
  for (let index = 0; index < 255; index++) {
    const bytes = Uint8Array.of(index, index ^ 255, 0);
    expected.update(bytes);
    const staged = resultValue(grants.stage({ name, bytes, offset, last: false }));
    offset += bytes.length;
    expect(staged).toEqual({ received: offset });
  }
  const bytes = Uint8Array.of(255);
  expected.update(bytes);
  const file = resultValue(grants.take(fileGrant(resultValue(grants.stage({ name, bytes, offset })))));
  const digest = expected.digest('hex');
  expect(file.contentHash).toBe(digest);
  expect(file.contentHash).toBe(digest);
});
