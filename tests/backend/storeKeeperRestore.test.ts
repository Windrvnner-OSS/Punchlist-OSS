// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { StoreKeeper, type WantedDoc } from '../../src/backend/storeKeeper';
import { StandInService } from '../../src/backend/service';
import { MissingSourceRead } from '../../src/backend/presence';
import type { SourceRecord } from '../../src/backend/sourceRecord';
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
const source = (n: number, dealId = 'd1'): SourceRecord => ({ from: { dealId }, docId: id(n) });
const doc = (n: number, dealId = 'd1'): WantedDoc => ({
  docId: id(n), name: `Document ${n}.pdf`, source: source(n, dealId),
  read: () => new TextEncoder().encode(`contents ${n}`),
});

/** The files that can be read again now, by deal and document; a deal missing here is a moved or deleted folder. */
function setup(limit = 3, readable = new Map<string, WantedDoc>()) {
  const svc = new StandInService();
  const local = new Mem();
  const keeper = new StoreKeeper(svc, local, { limit, recheckMs: 0 });
  const wire = (target: StoreKeeper) => {
    target.reread = async (record) => {
      const from = record.from as { dealId: string };
      const found = readable.get(`${from.dealId}/${record.docId}`);
      if (!found) throw new MissingSourceRead(`${from.dealId} ${record.docId}`);
      return found;
    };
  };
  wire(keeper);
  for (const n of [1, 2, 3, 4]) {
    readable.set(`d1/${id(n)}`, doc(n));
    readable.set(`d2/${id(n)}`, doc(n, 'd2'));
  }
  return { svc, local, keeper, readable, wire };
}

describe('a stored file the service lost is uploaded again from its source', () => {
  it('after more documents than the store holds have rotated through', async () => {
    const { svc, keeper } = setup(2);
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    for (const n of [2, 3, 4]) await keeper.ensure([doc(n)]);
    expect(svc.files.has(old)).toBe(false);
    const restored = (await keeper.restore([old])).get(old)!;
    expect(svc.files.has(restored)).toBe(true);
  });

  it('after the program restarted, from the record saved with the file', async () => {
    const { svc, local, keeper, wire } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    svc.files.delete(old);
    const restarted = new StoreKeeper(svc, local, { recheckMs: 0 });
    wire(restarted);
    expect(svc.files.has((await restarted.restore([old])).get(old)!)).toBe(true);
  });

  it('after this keeper itself took the file out to make room (the original #411 case)', async () => {
    const { svc, keeper } = setup(2);
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    await keeper.ensure([doc(2)]);
    await keeper.ensure([doc(3)]);                            // takes document 1 out of the store
    expect(svc.removed).toContain(old);
    const restored = (await keeper.restore([old])).get(old)!;
    expect(svc.files.has(restored)).toBe(true);
    expect(svc.removed).not.toContain(restored);              // nothing else was taken out to make room
  });

  it('after a look found the file gone from the store', async () => {
    const { svc, keeper } = setup(5);
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    svc.files.delete(old);
    await keeper.ensure([doc(2)]);                            // looks at the store and forgets document 1
    expect(keeper.loaded()).not.toContain(id(1));
    expect(svc.files.has((await keeper.restore([old])).get(old)!)).toBe(true);
  });

  it('saves nothing about a file that was uploaded again and is not lost any more', async () => {
    const { svc, local, keeper } = setup(2);
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    await keeper.ensure([doc(2)]);
    await keeper.ensure([doc(3)]);
    await keeper.ensure([doc(1)]);                            // used again: uploaded again, no longer dropped
    expect(JSON.parse(local.read('store-dropped.json')!)[old]).toBeUndefined();
    expect(svc.uploads).toBe(4);
  });

  it('reads the source of the caller whose id was lost when two deals hold identical bytes', async () => {
    const { svc, keeper, readable } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1, 'd1')]);
    await keeper.ensure([doc(1, 'd2')]);                      // the same bytes: a second source for the same file
    readable.delete(`d2/${id(1)}`);                           // the later caller's folder is gone
    svc.files.delete(old);
    expect(svc.files.has((await keeper.restore([old])).get(old)!)).toBe(true);
  });

  it('keeps every failure when no source of the file can be read', async () => {
    const { svc, keeper, readable } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1, 'd1')]);
    await keeper.ensure([doc(1, 'd2')]);
    readable.clear();
    svc.files.delete(old);
    const error = await keeper.restore([old]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(2);
    expect(svc.uploads).toBe(1);
  });

  it('names the file now held when another call already uploaded it again', async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    svc.files.delete(old);
    const first = (await keeper.restore([old])).get(old)!;
    const { [id(1)]: held } = await keeper.ensure([doc(1)]);
    expect(held).toBe(first);
    expect(svc.uploads).toBe(2);
  });

  it('never adopts a copy of the same name another PC uploaded, which may still be processing', async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    const name = svc.files.get(old)!.name;
    svc.files.delete(old);
    const theirs = await svc.upload({ name, bytes: new Uint8Array([1]) });
    const restored = (await keeper.restore([old])).get(old)!;
    expect(restored).not.toBe(theirs);
  });

  it('takes no other file out to make room, even beyond the limit', async () => {
    const { svc, keeper } = setup(2);
    const ids = await keeper.ensure([doc(1), doc(2)]);
    svc.files.delete(ids[id(1)]);
    await keeper.restore([ids[id(1)]]);
    expect(svc.files.has(ids[id(2)])).toBe(true);
    expect(svc.removed).toEqual([]);
  });

  it('does not name an id it holds no source for', async () => {
    const { svc, keeper } = setup();
    const { [id(1)]: old } = await keeper.ensure([{ ...doc(1), source: undefined }]);
    svc.files.delete(old);
    expect((await keeper.restore([old])).size).toBe(0);
  });

  it('does not upload a source that no longer hashes to the file (another key)', async () => {
    const { svc, keeper, readable } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    readable.set(`d1/${id(1)}`, { ...doc(1), variant: 'a'.repeat(64) });
    svc.files.delete(old);
    await expect(keeper.restore([old])).rejects.toBeInstanceOf(MissingSourceRead);
  });

  it('does not upload a document the presence check says is gone from this PC', async () => {
    const { svc, keeper, readable } = setup();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    const confirm = async (ids: readonly string[]) => ({
      present: [], missing: ids.map((docId) => ({ docId, reason: 'gone' })),
    });
    readable.set(`d1/${id(1)}`, { ...doc(1), confirm });
    svc.files.delete(old);
    await expect(keeper.restore([old])).rejects.toThrow(/left this PC's copy|gone/);
    expect(svc.uploads).toBe(1);
  });

  it('does not run the document callbacks again', async () => {
    const { svc, keeper, readable } = setup();
    const sent = vi.fn();
    const check = vi.fn();
    const first = { ...doc(1), sent, check };
    readable.set(`d1/${id(1)}`, first);
    const { [id(1)]: old } = await keeper.ensure([first]);
    svc.files.delete(old);
    sent.mockClear();
    check.mockClear();
    await keeper.restore([old]);
    expect(sent).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  it('forgets a source that no longer exists, for every file it was recorded for', async () => {
    const { local, keeper } = setup();
    const preview = { from: { file: '/tmp/preview.pdf', name: 'List.pdf' }, docId: id(1) };
    await keeper.ensure([{ ...doc(1), source: preview }]);
    await keeper.forgetSource(preview);
    expect(local.read('store.json')).not.toContain('preview.pdf');
  });
});
