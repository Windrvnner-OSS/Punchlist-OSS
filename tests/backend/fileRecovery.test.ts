import { describe, it, expect, afterEach } from 'vitest';
import { northService } from '../../src/backend/north';
import { tokenHolder } from '../../src/backend/signInToken';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { withFileRecovery, isFileMissing } from '../../src/backend/fileRecovery';
import { northStandIn } from './northStandIn';
import { Mem } from './reviewKit';

const TIERS = { fast: 'model-fast', standard: 'model-standard', thorough: 'model-thorough' };
const id = (n: number) => `doc_${String(n).padStart(24, '0')}`;
const doc = (n: number) => ({
  docId: id(n), name: `Doc ${n}.pdf`, read: () => new TextEncoder().encode(`%PDF-1.7 ${n}`),
});
let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

async function setUp() {
  const north = await northStandIn({ answer: (_b, files) => `read ${files.map((f) => f.filename).join(',')}` });
  close = north.close;
  const raw = northService({
    address: north.address, token: tokenHolder({ waitMs: 2000, token: 'good-token' }), models: TIERS,
    sleep: async () => {}, pollMs: 1,
  });
  const keeper = new StoreKeeper(raw, new Mem(), { recheckMs: 0 });
  return { north, raw, keeper, svc: withFileRecovery(raw, keeper) };
}
const lose = (north: Awaited<ReturnType<typeof setUp>>['north'], fileId: string) => north.files.delete(fileId);

describe('a file North no longer holds is uploaded again', () => {
  it('complete: repeats once with the new id', async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    expect(await svc.complete({ model: 'fast', prompt: 'q', files: [old] })).toContain(id(1));
    expect(north.chats).toHaveLength(1);   // the refused call is not recorded
    expect(north.chats[0].file_ids).not.toEqual([old]);
  });

  it('converse: repeats on the same conversation', async () => {
    const { north, keeper, svc } = await setUp();
    const first = await svc.converse!({ model: 'fast', prompt: 'hi' });
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    const next = await svc.converse!({ model: 'fast', prompt: 'q', files: [old], conversation: first.conversation });
    expect(next.text).toContain(id(1));
    expect(north.chats[1].conversation).toEqual({ id: first.conversation });
  });

  it('a later call that still holds the old id is recovered without another upload', async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    await svc.complete({ model: 'fast', prompt: 'a', files: [old] });
    const stored = north.files.size;
    await svc.complete({ model: 'fast', prompt: 'b', files: [old] });
    expect(north.files.size).toBe(stored);
  });

  it('a file with no remembered document raises North\'s own error', async () => {
    const { north, raw, svc } = await setUp();
    const old = await raw.upload({ name: `${id(1)}__Doc.pdf`, bytes: new TextEncoder().encode('x') });
    lose(north, old);
    await expect(svc.complete({ model: 'fast', prompt: 'q', files: [old] }))
      .rejects.toMatchObject({ status: 404, northCode: 'FILE_NOT_FOUND' });
  });

  it('a document that cannot be read raises that error with North\'s answer as its cause', async () => {
    const { north, keeper, svc } = await setUp();
    let readable = true;
    const { [id(1)]: old } = await keeper.ensure([{ ...doc(1), read: () => {
      if (!readable) throw new Error('staged copy is gone');
      return new Uint8Array([1]);
    } }]);
    lose(north, old);
    readable = false;
    const error = await svc.complete({ model: 'fast', prompt: 'q', files: [old] }).catch((e: Error) => e);
    expect(error).toMatchObject({ message: expect.stringContaining('staged copy is gone') });
    expect((error as Error).message).toContain('FILE_NOT_FOUND');            // what North had said stays in the text
    expect(((error as Error).cause as Error).message).toContain('staged copy is gone');
  });

  it('repeats only once: a second miss is raised', async () => {
    const { north, keeper, svc } = await setUp();
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    const miss = { path: '/v1/chat', status: 404, code: 'FILE_NOT_FOUND', message: 'File gone.' };
    north.faults.push(miss, miss, miss);
    await expect(svc.complete({ model: 'fast', prompt: 'q', files: [old] })).rejects.toMatchObject({ status: 404 });
    expect(north.faults).toHaveLength(1);
  });

  it('leaves calls without files and a lost conversation alone', async () => {
    const { svc } = await setUp();
    await expect(svc.converse!({ model: 'fast', prompt: 'q', conversation: 'conv_lost' }))
      .rejects.toMatchObject({ code: 'gone' });
  });
});

describe('a compacted agent transcript North no longer holds', () => {
  it('is uploaded again from its text, and a removed one is forgotten', async () => {
    const { north, svc } = await setUp();
    const bytes = new TextEncoder().encode('earlier turns');
    const old = await svc.upload!({ name: 'transcript-a.txt', bytes, transcript: true });
    lose(north, old);
    expect(await svc.complete({ model: 'fast', prompt: 'q', files: [old] })).toContain('transcript-a.txt');
    const stored = north.files.size;
    await svc.complete({ model: 'fast', prompt: 'q again', files: [old] });
    expect(north.files.size).toBe(stored);
    const dropped = await svc.upload!({ name: 'transcript-b.txt', bytes, transcript: true });
    await svc.remove!(dropped);
    await expect(svc.complete({ model: 'fast', prompt: 'q', files: [dropped] }))
      .rejects.toMatchObject({ status: 404, northCode: 'FILE_NOT_FOUND' });
  });
});

describe('a transcript that two calls lose together', () => {
  it('is uploaded once, and the copy that replaced it is the one a removal takes out', async () => {
    const { north, svc } = await setUp();
    const old = await svc.upload!({ name: 'transcript-c.txt', bytes: new TextEncoder().encode('t'), transcript: true });
    lose(north, old);
    await Promise.all([
      svc.complete({ model: 'fast', prompt: 'a', files: [old] }),
      svc.complete({ model: 'fast', prompt: 'b', files: [old] }),
    ]);
    expect(north.files.size).toBe(1);
    await svc.remove!(old);
    expect(north.files.size).toBe(0);
  });

  it('is not uploaded again when it is still there and only a document was lost', async () => {
    const { north, keeper, svc } = await setUp();
    const bytes = new TextEncoder().encode('t');
    const kept = await svc.upload!({ name: 'transcript-d.txt', bytes, transcript: true });
    const { [id(1)]: old } = await keeper.ensure([doc(1)]);
    lose(north, old);
    await svc.complete({ model: 'fast', prompt: 'a', files: [old, kept] });
    expect([...north.files.values()].filter((f) => f.filename === 'transcript-d.txt')).toHaveLength(1);
  });
});

describe('a call that lost a transcript another call has already uploaded again', () => {
  it('repeats with the new id and uploads nothing more', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let slowCall = true;
    const ids = ['X', 'Y'];
    const missing = Object.assign(new Error('gone'), { status: 404, northCode: 'FILE_NOT_FOUND' });
    const fake = {
      complete: async (input: { files?: string[] }) => {
        if (input.files?.[0] !== 'X') return 'ok';
        if (slowCall) { slowCall = false; await held; }
        throw missing;
      },
      upload: async () => ids.shift()!,
      list: async () => [],
      remove: async () => {},
    };
    const svc = withFileRecovery(fake as never, { restore: async () => new Map() });
    await svc.upload!({ name: 't.txt', bytes: new Uint8Array([1]), transcript: true });    // gets id X
    const slow = svc.complete({ model: 'fast', prompt: 'a', files: ['X'] });
    await expect(svc.complete({ model: 'fast', prompt: 'b', files: ['X'] })).resolves.toBe('ok');
    release();
    await expect(slow).resolves.toBe('ok');
    expect(ids).toEqual([]);                                  // exactly one more upload (Y)
  });
});

describe('isFileMissing', () => {
  it('is a 404 that names a file, not a file still being processed', () => {
    expect(isFileMissing({ status: 404, northCode: 'FILE_NOT_FOUND' })).toBe(true);
    expect(isFileMissing({ status: 400, northCode: 'FILE_NOT_READY' })).toBe(false);
    expect(isFileMissing({ status: 404, northCode: 'CONVERSATION_NOT_FOUND' })).toBe(false);
    expect(isFileMissing(new Error('x'))).toBe(false);
  });
});
