import fs from 'node:fs';
import { endianness } from 'node:os';
import path from 'node:path';
import { BUSY_WAITS, nodeFolder, pause } from './nodeFolder';
import { temporaryFileName } from './temporaryFile.mjs';

export interface MeaningSnapshot {
  vectors: Float32Array;
  /** Start is the offset in floats, and count is the number of rows. */
  spans: ReadonlyMap<string, { start: number; count: number }>;
}

export interface MeaningFile {
  has(docId: string): boolean;
  rowCount(docId: string): number | undefined;
  put(docId: string, vectors: Float32Array): Promise<void>;
  load(): Promise<MeaningSnapshot>;
  compact(liveIds: ReadonlySet<string>): Promise<boolean>;
  close(): Promise<void>;
}

interface Frame {
  header: number;
  payload: number;
  count: number;
}

const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT;
const LITTLE_ENDIAN = endianness() === 'LE';

function open(file: string, flags: string): number {
  for (let attempt = 0; ; attempt++) {
    try {
      return fs.openSync(file, flags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const wait = BUSY_WAITS[attempt];
      if (wait === undefined || !['EBUSY', 'EPERM', 'EACCES'].includes(code ?? '')) throw error;
      pause(wait);
    }
  }
}

function usingFile<T>(file: string, flags: string, run: (fd: number) => T): T {
  const fd = open(file, flags);
  try {
    return run(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readAll(fd: number, bytes: Buffer, length: number, position: number): void {
  for (let offset = 0; offset < length;) {
    const read = fs.readSync(fd, bytes, offset, length - offset, position + offset);
    if (!read) throw new Error('Unexpected end of meaning index.');
    offset += read;
  }
}

function writeAll(fd: number, bytes: Buffer): void {
  for (let offset = 0; offset < bytes.length;) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
    if (!written) throw new Error('Could not write meaning index.');
    offset += written;
  }
}

function frameHeader(fd: number, start: number, length: number, scratch: Buffer) {
  // Keep bytes intact across reads, including multibyte ids.
  const chunks: Buffer[] = [];
  for (let offset = start; offset < length;) {
    const count = Math.min(scratch.length, length - offset);
    readAll(fd, scratch, count, offset);
    const newline = scratch.subarray(0, count).indexOf(10);
    if (newline >= 0) {
      const tail = scratch.subarray(0, newline);
      const header = chunks.length ? Buffer.concat([...chunks, tail]) : tail;
      return { data: JSON.parse(header.toString('utf8')) as { id: unknown; count: number },
        payload: offset + newline + 1 };
    }
    chunks.push(Buffer.from(scratch.subarray(0, count)));
    offset += count;
  }
  return null;
}

function scan(fd: number, rowBytes: number) {
  const length = fs.fstatSync(fd).size;
  const frames = new Map<string, Frame>();
  const scratch = Buffer.allocUnsafe(4096);
  let end = 0;
  while (end < length) {
    const header = frameHeader(fd, end, length, scratch);
    if (!header) break;
    const { data, payload } = header;
    if (!data || typeof data.id !== 'string' || !Number.isSafeInteger(data.count) || data.count < 0) {
      throw new Error('Invalid meaning index frame.');
    }
    if (data.count > Math.floor((length - payload) / rowBytes)) break;
    frames.set(data.id, { header: end, payload, count: data.count });
    end = payload + data.count * rowBytes;
  }
  return { frames, end };
}

function compact(file: string, rowBytes: number, frames: Map<string, Frame>, liveIds: ReadonlySet<string>) {
  const folder = nodeFolder(path.dirname(file));
  const name = path.basename(file);
  const temporary = temporaryFileName(name);
  try {
    usingFile(file, 'r', (source) => usingFile(path.join(path.dirname(file), temporary), 'wx', (target) => {
      const block = Buffer.allocUnsafe(64 * 1024);
      for (const [id, frame] of frames) {
        if (!liveIds.has(id)) continue;
        const end = frame.payload + frame.count * rowBytes;
        for (let offset = frame.header; offset < end;) {
          const length = Math.min(end - offset, block.length);
          readAll(source, block, length, offset);
          writeAll(target, block.subarray(0, length));
          offset += length;
        }
      }
      fs.fsyncSync(target);
    }));
    folder.move(temporary, name);
  } catch (error) {
    try {
      folder.remove(temporary);
    } catch {
      // Keep the replacement error if the temporary file is also held.
    }
    throw error;
  }
}

function loadSnapshot(file: string, frames: ReadonlyMap<string, Frame>, dimensions: number): MeaningSnapshot {
  let rows = 0;
  for (const frame of frames.values()) rows += frame.count;
  const vectors = new Float32Array(rows * dimensions);
  const spans = new Map<string, { start: number; count: number }>();
  if (!frames.size) return { vectors, spans };
  usingFile(file, 'r', (fd) => {
    let start = 0;
    for (const [id, frame] of frames) {
      const size = frame.count * dimensions;
      const bytes = Buffer.from(vectors.buffer, start * FLOAT_BYTES, size * FLOAT_BYTES);
      readAll(fd, bytes, bytes.length, frame.payload);
      if (!LITTLE_ENDIAN) bytes.swap32();
      spans.set(id, { start, count: frame.count });
      start += size;
    }
  });
  return { vectors, spans };
}

export async function openMeaningFile(
  file: string,
  dimensions: number,
  liveIds?: ReadonlySet<string>,
): Promise<MeaningFile> {
  if (!Number.isSafeInteger(dimensions) || dimensions < 1) throw new Error('Invalid meaning index dimensions.');
  const folder = nodeFolder(path.dirname(file));
  const rowBytes = dimensions * FLOAT_BYTES;
  const read = () => usingFile(file, 'r', (fd) => scan(fd, rowBytes));
  let records = folder.list().includes(path.basename(file)) ? read() : { frames: new Map<string, Frame>(), end: 0 };
  async function compactLive(ids: ReadonlySet<string>): Promise<boolean> {
    let liveBytes = 0;
    for (const [id, frame] of records.frames) {
      if (ids.has(id)) liveBytes += frame.payload - frame.header + frame.count * rowBytes;
    }
    if (liveBytes === folder.size(path.basename(file))) return false;
    if (!folder.list().includes(path.basename(file))) return false;
    compact(file, rowBytes, records.frames, ids);
    records = read();
    return true;
  }

  if (liveIds) await compactLive(liveIds);

  // The worker owns this file. Synchronous operations cannot interleave, including tail recovery and snapshot load.
  return {
    has: (id) => records.frames.has(id),
    rowCount: (id) => records.frames.get(id)?.count,
    async put(id, vectors) {
      if (vectors.length % dimensions !== 0) throw new Error('Invalid meaning index row length.');
      const count = vectors.length / dimensions;
      const header = Buffer.from(`${JSON.stringify({ id, count })}\n`);
      const view = Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength);
      const bytes = LITTLE_ENDIAN ? view : Buffer.from(view).swap32();
      usingFile(file, 'a+', (fd) => {
        if (fs.fstatSync(fd).size !== records.end) fs.ftruncateSync(fd, records.end);
        try {
          writeAll(fd, header);
          writeAll(fd, bytes);
          fs.fsyncSync(fd);
        } catch (error) {
          fs.ftruncateSync(fd, records.end);
          fs.fsyncSync(fd);
          throw error;
        }
      });
      const payload = records.end + header.length;
      records.frames.set(id, { header: records.end, payload, count });
      records.end = payload + bytes.length;
    },
    compact: compactLive,
    async load() {
      return loadSnapshot(file, records.frames, dimensions);
    },
    // Each operation closes its own descriptor before returning.
    async close() {},
  };
}
