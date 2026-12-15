import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { control } from '../../src/control';
import { openMeaningFile } from '../../src/backend/meaningFile';
import { BLOCK_BYTES, scanFrames } from '../../src/backend/meaningFrames';
import { MeaningShare } from '../../src/backend/meaningShare';
import { meaningModelSpec } from '../../src/backend/meaningModels';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import type { MeaningModel } from '../../src/domain/meaningSearch';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { dealId, localPath, sharedIndex, unit } from './meaningIndexKit';


type ReadArgs = [fd: number, buffer: NodeJS.ArrayBufferView, offset?: number | fs.ReadOptions,
  length?: number, position?: fs.ReadPosition | null];

const key = '0123456789abcdef';
const ids = Array.from({ length: 2000 }, (_, index) => `document-${index}`);
const sample = ids.slice(0, 120);
let shared: string;

beforeEach(() => {
  shared = path.join(localPath, 'shared');
  fs.mkdirSync(shared);
});

afterEach(() => {
  vi.restoreAllMocks();
  installErrorNotes(undefined);
});

const share = (model: MeaningModel = 'small') =>
  new MeaningShare(shared, model, key, meaningModelSpec(model).dimensions);
const pc = (name: string, model: MeaningModel = 'small') => sharedIndex(name, () => share(model), model);
const packs = () => fs.readdirSync(shared).filter((name) => name.startsWith('meaning-pack'));
const cover = (index: MeaningSearch, docIds = sample, scope = dealId, pass = 1) =>
  index.cover(scope, { docIds, completeListing: true }, pass);

async function* passages(docId: string) {
  yield [`First passage of ${docId}`];
  yield [`Second passage of ${docId}`, `Third passage of ${docId}`];
}

async function fill(index: MeaningSearch, docIds = sample, scope = dealId) {
  for (const id of docIds) {
    if (await index.needs(scope, id, 1)) await index.put(scope, id, passages(id));
  }
}

it('adopts 2,000 documents in batches with identical rankings and zero passage encodes', async () => {
  const first = pc('first');
  await fill(first.index, ids);
  await cover(first.index, ids);
  expect(packs().length).toBeGreaterThan(0);
  const second = pc('second');
  const missing = await second.index.missing(dealId, ids, 1);
  const size = control.limits.meaningIngestBatch;
  const adopted: string[] = [];
  for (let offset = 0; offset < missing.length; offset += size) {
    adopted.push(...await second.index.adopt(dealId, missing.slice(offset, offset + size), 1));
  }
  expect(adopted).toEqual(ids);
  await fill(second.index, ids);
  await cover(second.index, ids);
  expect(second.encode).not.toHaveBeenCalled();
  const query = `First passage of ${ids[0]}`;
  const ranking = await second.index.rank(dealId, query, ids);
  expect(ranking.result).toMatchObject({ ok: true });
  expect(ranking).toEqual(await first.index.rank(dealId, query, ids));
});

it('publishes partial coverage after placement recovers and preserves the serving tier', async () => {
  const first = pc('first');
  await fill(first.index);
  await cover(first.index);
  expect(packs().length).toBeGreaterThan(0);
  await first.index.close();
  const replacement = pc('first', 'medium');
  const partial = sample.slice(0, 100);
  await fill(replacement.index, partial);
  const notes: string[] = [];
  installErrorNotes(({ text }) => notes.push(text));
  const link = fs.linkSync;
  const refusal = vi.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
    if (path.dirname(String(target)) !== shared) return link(source, target);
    throw Object.assign(new Error('Shared meaning folder is read-only'), { code: 'EROFS' });
  });
  const copy = fs.copyFileSync;
  const copyRefusal = vi.spyOn(fs, 'copyFileSync').mockImplementation((source, target, flags) => {
    if (path.dirname(String(target)) !== shared) return copy(source, target, flags);
    throw Object.assign(new Error('Shared meaning folder is read-only'), { code: 'EROFS' });
  });
  await cover(replacement.index);
  expect(notes.some((note) => note.includes('Shared meaning folder is read-only'))).toBe(true);
  expect(packs().filter((name) => name.includes('-medium-'))).toEqual([]);
  refusal.mockRestore();
  copyRefusal.mockRestore();
  await cover(replacement.index);
  expect(packs().filter((name) => name.includes('-medium-'))).toHaveLength(1);
  await replacement.index.close();
  const reopened = pc('first', 'medium');
  fs.rmSync(path.join(shared, packs().find((name) => name.includes('-medium-'))!));
  await cover(reopened.index);
  expect(packs().filter((name) => name.includes('-medium-'))).toHaveLength(1);
  expect(reopened.encode).not.toHaveBeenCalled();
  expect((await reopened.index.rank(dealId, 'passages', sample)).status?.serving).toBe('small');
});

function packRecordOffsets() {
  const fd = fs.openSync(path.join(shared, packs()[0]), 'r');
  try {
    const packSize = fs.fstatSync(fd).size;
    const frames = scanFrames(fd, meaningModelSpec('small').dimensions * Float32Array.BYTES_PER_ELEMENT);
    const first = frames[Symbol.iterator]().next();
    if (first.done) throw new Error('Missing first record frame');
    return { packSize, secondFrame: first.value.end };
  } finally {
    fs.closeSync(fd);
  }
}

it('adopts a repaired pack with the same name, size and modification time without encoding', async () => {
  const publisher = pc('publisher');
  await fill(publisher.index);
  await cover(publisher.index);
  expect(packs()).toHaveLength(1);
  const pack = path.join(shared, packs()[0]);
  const good = fs.readFileSync(pack);
  const damaged = Buffer.from(good);
  damaged[100] ^= 0xff;
  const time = new Date(0);
  fs.writeFileSync(pack, damaged);
  fs.utimesSync(pack, time, time);
  const before = fs.statSync(pack, { bigint: true });

  const reader = pc('reader');
  expect(await reader.index.missing(dealId, sample, 1)).toEqual(sample);
  expect(await reader.index.adopt(dealId, sample, 1)).toEqual([]);

  fs.writeFileSync(pack, good);
  fs.utimesSync(pack, time, time);
  const after = fs.statSync(pack, { bigint: true });
  expect(after.size).toBe(before.size);
  expect(after.mtimeNs).toBe(before.mtimeNs);
  expect(after.ctimeNs).not.toBe(before.ctimeNs);
  await reader.index.endPass(1);
  expect(await reader.index.missing(dealId, sample, 2)).toEqual(sample);
  expect(await reader.index.adopt(dealId, sample, 2)).toEqual(sample);
  expect(reader.encode).not.toHaveBeenCalled();
});

it('cancels a partially copied document after a pack read error and republishes the local fallback', async () => {
  const first = pc('first');
  await fill(first.index);
  await cover(first.index);
  expect(packs()).toHaveLength(1);
  const reader = pc('reader');
  const missing = await reader.index.missing(dealId, sample, 1);
  const { packSize, secondFrame } = packRecordOffsets();
  const read = fs.readSync;
  let secondFrameReads = 0;
  const notes: string[] = [];
  installErrorNotes(({ text }) => notes.push(text));
  const fault = vi.spyOn(fs, 'readSync').mockImplementation((...args: ReadArgs) => {
    const [fd, buffer, offset, length, position] = args;
    if (fs.fstatSync(fd).size === packSize && position === secondFrame && ++secondFrameReads === 2) {
      throw new Error('Shared meaning read interrupted');
    }
    return typeof offset === 'number'
      ? read(fd, buffer, offset, length!, position!) : read(fd, buffer, offset);
  });
  expect(await reader.index.adopt(dealId, missing.slice(0, 1), 1)).toEqual([]);
  fault.mockRestore();
  expect(notes.some((note) => note.includes('Shared meaning read interrupted'))).toBe(true);
  expect(await reader.index.missing(dealId, sample, 1)).toEqual(sample);
  await fill(reader.index, missing.slice(0, 1));
  expect(reader.encode).toHaveBeenCalledTimes(2);
  await cover(reader.index, missing.slice(0, 1));
  expect(packs()).toHaveLength(2);
});

it('publishes only confirmed inventory after an invalidated listing or end of ingestion', async () => {
  const { index } = pc('first');
  await fill(index);
  await index.endIngestion();
  expect(packs()).toEqual([]);
  await index.cover(dealId, { docIds: sample, completeListing: false }, 1);
  await index.endIngestion();
  expect(packs()).toEqual([]);
  await cover(index, []);
  expect(packs()).toEqual([]);
  await cover(index, sample.slice(0, 100));
  const peer = pc('peer');
  expect(await peer.index.adopt(dealId, sample, 1)).toEqual(sample.slice(0, 100));
});

it('excludes record scopes and zero-row documents from sharing', async () => {
  const { index } = pc('first');
  const scope = `${dealId}-records-qa`;
  await fill(index, sample, scope);
  await cover(index, sample, scope);
  expect(packs()).toEqual([]);
  await fill(index, sample.slice(0, 100));
  for (const id of sample.slice(100)) await index.put(dealId, id, (async function* () {})());
  await cover(index);
  const row = unit('small');
  const source = await openMeaningFile(path.join(localPath, 'records.bin'), row.length);
  for (const docId of sample) {
    const writer = source.begin(docId);
    writer.append(row);
    writer.commit();
  }
  share().publish(scope, sample.map((docId) => ({ docId, file: source })), 1);
  const peer = pc('peer');
  expect(await peer.index.adopt(scope, sample, 1)).toEqual([]);
  expect(await peer.index.needs(scope, sample[0], 1)).toBe(true);
  expect(await peer.index.adopt(dealId, sample, 1)).toEqual(sample.slice(0, 100));
  share().publish(dealId, sample.slice(100).map((docId) => ({ docId, file: source })), 1);
  await index.endPass(1);
  await index.missing(dealId, sample, 2);
  expect(await index.adopt(dealId, sample, 2)).toEqual([]);
  expect(await index.needs(dealId, sample[100], 2)).toBe(false);
});

it('retries an unavailable shared folder on a later pass', async () => {
  fs.rmSync(shared, { recursive: true });
  fs.writeFileSync(shared, 'folder is unavailable');
  const notes: string[] = [];
  installErrorNotes(({ text }) => notes.push(text));
  const { index, encode } = pc('first');
  await fill(index);
  await cover(index);
  expect(notes.length).toBeGreaterThan(0);
  fs.rmSync(shared);
  fs.mkdirSync(shared);
  await index.endPass(1);
  await index.missing(dealId, sample, 2);
  await cover(index, sample, dealId, 2);
  expect(packs()).toHaveLength(1);
  expect(encode).toHaveBeenCalledTimes(sample.length * 2);
});

it('adopts only the requested model tier', async () => {
  const small = pc('small');
  await fill(small.index);
  await cover(small.index);
  const medium = pc('medium', 'medium');
  expect(await medium.index.adopt(dealId, sample, 1)).toEqual([]);
  await fill(medium.index);
  await cover(medium.index);
  expect(packs()).toHaveLength(2);
  const peer = pc('peer', 'medium');
  expect(await peer.index.adopt(dealId, sample, 1)).toEqual(sample);
  expect(peer.encode).not.toHaveBeenCalled();
});

it('lists a team folder once per coverage pass and reads only the 100 pack footers', async ({ annotate }) => {
  const first = pc('first');
  await fill(first.index, ids);
  await cover(first.index, ids);
  expect(packs()).toHaveLength(1);
  const name = packs()[0];
  const original = path.join(shared, name);
  for (let copy = 1; copy < 100; copy++) {
    fs.linkSync(original, path.join(shared, `${name}.conflict-${copy}`));
    fs.writeFileSync(path.join(shared, `documents-team-${copy}.jsonl`), '{}\n');
  }
  const list = vi.spyOn(fs, 'readdirSync');
  const read = fs.readSync;
  const open = fs.openSync;
  const descriptors = new Set<number>();
  let opens = 0;
  vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    const fd = open(file, flags, mode);
    if (path.dirname(String(file)) === shared) {
      opens++;
      descriptors.add(fd);
    } else descriptors.delete(fd);
    return fd;
  });
  const trailer = Buffer.alloc(8);
  const fd = open(original, 'r');
  const packSize = fs.fstatSync(fd).size;
  read(fd, trailer, 0, 8, packSize - 8);
  fs.closeSync(fd);
  const footerStart = packSize - 8 - Number(trailer.readBigUInt64LE());
  let bytes = 0;
  let peak = process.memoryUsage().heapUsed;
  vi.spyOn(fs, 'readSync').mockImplementation((...args: ReadArgs) => {
    const [fd, buffer, offset, length, position] = args;
    if (descriptors.has(fd)) {
      expect(Number(position)).toBeGreaterThanOrEqual(footerStart);
      expect(length).toBeLessThanOrEqual(BLOCK_BYTES);
      bytes += Number(length);
      peak = Math.max(peak, process.memoryUsage().heapUsed);
    }
    return typeof offset === 'number'
      ? read(fd, buffer, offset, length!, position!) : read(fd, buffer, offset);
  });
  await first.index.endPass(1);
  const started = performance.now();
  expect(await first.index.missing(dealId, ids, 2)).toEqual([]);
  for (const id of ids) expect(await first.index.needs(dealId, id, 2)).toBe(false);
  await cover(first.index, ids, dealId, 2);
  expect(opens).toBe(100);
  expect(list.mock.calls.filter(([folder]) => folder === shared)).toHaveLength(1);
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThan(100 * packSize);
  const elapsed = Math.round(performance.now() - started);
  await annotate(`Shared coverage read ${bytes} bytes in ${elapsed} ms, sampled peak heap ${peak} bytes`);
  expect(packs()).toHaveLength(100);
});

it('stops adopting between documents when the index closes', async () => {
  const first = pc('first');
  await fill(first.index);
  await cover(first.index);
  const reader = pc('reader');
  const adopt = reader.index.adopt(dealId, sample, 1);
  const result = expect(adopt).rejects.toThrow('Meaning search is closed');
  await nextTurn();
  await reader.index.close();
  await result;
  const reopened = pc('reader');
  const missing = await reopened.index.missing(dealId, sample, 1);
  expect(missing.length).toBeGreaterThan(0);
  expect(missing.length).toBeLessThan(sample.length);
});

async function publishSmallPacks(): Promise<void> {
  const row = unit('small');
  const source = await openMeaningFile(path.join(localPath, 'pack-records.bin'), row.length);
  const publisher = share();
  for (let offset = 0; offset < ids.length; offset += 20) {
    const group = ids.slice(offset, offset + 20);
    for (const docId of group) {
      const writer = source.begin(docId);
      writer.append(row);
      writer.commit();
    }
    publisher.publish(dealId, group.map((docId) => ({ docId, file: source })), 1);
  }
}

it('lists 100 packs once for 2,000 document lookups and reuses unchanged footers', async () => {
  await publishSmallPacks();
  expect(packs()).toHaveLength(100);
  const reader = pc('many-pack-reader');
  const list = vi.spyOn(fs, 'readdirSync');
  const read = fs.readSync;
  const footers = new Map<number, number>();
  vi.spyOn(fs, 'readSync').mockImplementation((...args: ReadArgs) => {
    const [fd, , , length, position] = args;
    if (length === 8) {
      const { ino, size } = fs.fstatSync(fd);
      if (position === size - 8) footers.set(ino, (footers.get(ino) ?? 0) + 1);
    }
    return Reflect.apply(read, fs, args);
  });
  expect(await reader.index.missing(dealId, [], 1)).toEqual([]);
  expect([...footers.values()]).toEqual(Array(100).fill(1));
  for (const id of ids) expect(await reader.index.needs(dealId, id, 1)).toBe(false);
  expect(await reader.index.missing(dealId, [], 1)).toEqual([]);
  expect(list.mock.calls.filter(([folder]) => folder === shared)).toHaveLength(1);
  await reader.index.endPass(1);
  expect(await reader.index.missing(dealId, [], 2)).toEqual([]);
  expect(list.mock.calls.filter(([folder]) => folder === shared)).toHaveLength(2);
  expect([...footers.values()]).toEqual(Array(100).fill(1));
  expect(reader.encode).not.toHaveBeenCalled();
});

it('loads replacement footer entries before adopting any old entry', async () => {
  const publisher = pc('footer-publisher');
  await fill(publisher.index, sample);
  await cover(publisher.index, sample);
  const good = path.join(shared, packs()[0]);
  const parked = path.join(localPath, 'parked-pack');
  fs.renameSync(good, parked);
  const other = pc('other-footer-publisher');
  const otherIds = ids.slice(120, 240);
  await fill(other.index, otherIds);
  await cover(other.index, otherIds);
  fs.renameSync(path.join(shared, packs()[0]), good);
  const reader = pc('footer-reader');
  expect(await reader.index.missing(dealId, otherIds, 1)).toEqual(otherIds);
  fs.renameSync(parked, good);
  expect(await reader.index.missing(dealId, sample, 2)).toEqual(sample);
  expect(await reader.index.adopt(dealId, sample, 2)).toEqual(sample);
  expect(reader.encode).not.toHaveBeenCalled();
});

it('adopts a repaired pack on the next pass when the first adoption opens a replacement', async () => {
  const publisher = pc('publisher-before-replacement');
  await fill(publisher.index);
  await cover(publisher.index);
  const pack = path.join(shared, packs()[0]);
  const good = path.join(localPath, 'intact-pack');
  fs.copyFileSync(pack, good);
  const changed = fs.readFileSync(pack);
  changed[100] ^= 0xff;
  fs.writeFileSync(pack, changed);

  const listedVersion = fs.statSync(pack, { bigint: true });
  const reader = pc('reader-before-replacement');
  expect(await reader.index.missing(dealId, sample, 1)).toEqual(sample);
  fs.renameSync(good, pack);
  expect(await reader.index.adopt(dealId, sample, 1)).toEqual([]);
  await reader.index.endPass(1);
  // Make the next listing report the cached version, so only explicit eviction reloads the footer.
  const stat = vi.spyOn(fs, 'fstatSync').mockReturnValueOnce(listedVersion);
  const read = vi.spyOn(fs, 'readSync');
  await reader.index.missing(dealId, [], 2);
  expect(read.mock.calls.some(([, , , length, position]: ReadArgs) => (
    length === 8 && position === Number(listedVersion.size) - 8
  ))).toBe(true);
  stat.mockRestore();
  read.mockRestore();
  await reader.index.endPass(2);
  expect(await reader.index.adopt(dealId, sample, 3)).toEqual(sample);
  expect(reader.encode).not.toHaveBeenCalled();
});
