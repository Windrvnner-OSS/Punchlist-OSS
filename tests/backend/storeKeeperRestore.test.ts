// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { StandInService } from '../../src/backend/service';
import type { Folder } from '../../src/backend/logRepository';

class Mem implements Folder {
  files = new Map<string, string>();
  list() { return [...this.files.keys()]; }
  size(n: string) { const t = this.files.get(n); return t == null ? -1 : Buffer.byteLength(t); }
  read(n: string) { return this.files.get(n) ?? null; }
  append(n: string, t: string) { this.files.set(n, (this.files.get(n) ?? '') + t); }
  write(n: string, t: string) { this.files.set(n, t); }
}
const id = (n: number) => `doc_${String(n).padStart(24, '0')}`;
const doc = (n: number) => ({ docId: id(n), name: `Document ${n}.pdf`, read: () => new TextEncoder().encode(`contents ${n}`) });
function setup(limit = 3) {
  const svc = new StandInService();
  const local = new Mem();
  return { svc, local, keeper: new StoreKeeper(svc, local, { limit, recheckMs: 0 }) };
}

describe('a stored file the service lost is restored from its document', () => {
  it('uploads the document again and names the new id', async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    svc.files.delete(old);
    const restored = await keeper.restore([old]);
    expect(restored.size).toBe(1);
    expect(svc.files.has(restored.get(old)!)).toBe(true);
    expect(svc.uploads).toBe(2);
  });

  it('goes over the limit by one rather than taking another file out', async () => {
    const { svc, keeper } = setup(2);
    const ids = await keeper.ensure([doc(1), doc(2)]);
    svc.files.delete(ids[id(1)]);
    await keeper.restore([ids[id(1)]]);
    expect(svc.files.has(ids[id(2)])).toBe(true);
    expect(svc.removed).toEqual([]);
  });

  it('keeps the copy another PC uploaded instead of uploading a third', async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    const name = svc.files.get(old)!.name;
    svc.files.delete(old);
    const theirs = await svc.upload({ name, bytes: new Uint8Array([1]) });
    const restored = await keeper.restore([old]);
    expect(restored.get(old)).toBe(theirs);
    expect(svc.uploads).toBe(2);
  });

  it('maps a stale id again on a later call, to the copy already restored', async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    svc.files.delete(old);
    const first = (await keeper.restore([old])).get(old);
    const second = (await keeper.restore([old])).get(old);
    expect(second).toBe(first);
    expect(svc.uploads).toBe(2);
  });

  it('does not name an id it holds no document for', async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    const restarted = new StoreKeeper(svc, new Mem());
    expect((await restarted.restore([old])).size).toBe(0);
  });

  it('raises the read error, with the file-missing error behind it, when the document cannot be read', async () => {
    const { svc, keeper } = setup();
    let readable = true;
    const { [id(1)]: old } = await keeper.ensure([{ ...doc(1), read: () => {
      if (!readable) throw new Error('staged copy is gone');
      return new Uint8Array([1]);
    } }]);
    svc.files.delete(old);
    readable = false;
    await expect(keeper.restore([old])).rejects.toThrow('staged copy is gone');
  });

  it('uploads from the renewed document when the remembered one can no longer be read', async () => {
    const { svc, keeper } = setup();
    const staged = { ...doc(1), read: () => { throw new Error('staged copy is gone'); } };
    const renewed = doc(1);
    const first = await keeper.ensure([{ ...doc(1) }]);
    const old = first[id(1)];
    await keeper.ensure([{ ...staged, renew: async () => renewed }]);
    svc.files.delete(old);
    const restored = await keeper.restore([old]);
    expect(svc.files.has(restored.get(old)!)).toBe(true);
  });

  it('does not run the document callbacks again', async () => {
    const { svc, keeper } = setup();
    const sent = vi.fn();
    const check = vi.fn();
    const { [id(1)]: old } = await keeper.ensure([{ ...doc(1), sent, check }]);
    svc.files.delete(old);
    sent.mockClear();
    check.mockClear();
    await keeper.restore([old]);
    expect(sent).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });
});
