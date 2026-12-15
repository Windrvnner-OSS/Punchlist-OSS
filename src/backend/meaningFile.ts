import fs from 'node:fs';
import { endianness } from 'node:os';
import path from 'node:path';
import { BLOCK_BYTES, type Frame, readAll, scanFrames, writeAll, writeFrame } from './meaningFrames';
import { control } from '../control';
import { nodeFolder, retryWhenBusy } from './nodeFolder';
import { temporaryFileName } from './temporaryFile.mjs';
import { noted } from '../ports/errorNotes';
import { withPublishedFile } from './publishedBytes';

type Rows = { docId: string; vectors: Float32Array };

export interface MeaningFile {
  has(docId: string): boolean;
  readonly workFolder: string;
  recordBytes(docId: string): number | undefined;
  copyRecord(docId: string, into: (bytes: Buffer) => void, block?: Buffer): void;
  rowCount(docId: string): number | undefined;
  begin(docId: string): { append(vectors: Float32Array): void; commit(): void; cancel(): void };
  rows(ids: ReadonlySet<string>): Iterable<Rows>;
  releaseRows(): void;
  compact(liveIds: ReadonlySet<string>): Promise<boolean>;
  generation(): number;
  markComplete(generation: number): void;
}

interface RecordFrames {
  parts: Frame[];
  start: number;
  end: number;
  count: number;
}

const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT;
const LITTLE_ENDIAN = endianness() === 'LE';
const EMPTY = Buffer.alloc(0);

function open(file: string, flags: string): number {
  return retryWhenBusy(() => fs.openSync(file, flags));
}

function usingFile<T>(file: string, flags: string, run: (fd: number) => T): T {
  const fd = open(file, flags);
  try {
    return run(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function scan(fd: number, rowBytes: number) {
  const docs = new Map<string, RecordFrames>();
  let parts: Frame[] = [];
  let end = 0;
  let sealBytes = 0;
  let generation = 0;
  let settled = 0;
  let damaged = false;
  for (const frame of scanFrames(fd, rowBytes)) {
    if (frame.start !== end) {
      damaged = true;
      parts = [];
    }
    end = frame.end;
    const { header } = frame;
    if (header.kind === 'batch') {
      parts.push(frame);
      continue;
    }
    settled = end;
    if (header.kind === 'complete') {
      sealBytes += frame.end - frame.start;
      generation = header.generation;
    }
    if (header.kind === 'commit' && header.parts === parts.length &&
      parts.every((part) => part.header.kind === 'batch' && part.header.id === header.id)) {
      const bytes = parts.reduce((size, part) => size + part.end - part.payload, 0);
      docs.set(header.id, { parts, start: parts[0]?.start ?? frame.start, end, count: bytes / rowBytes });
    }
    parts = [];
  }
  return { docs, end: settled, sealBytes: damaged ? 0 : sealBytes, generation: damaged ? 0 : generation };
}

function streamRecord(source: number, record: RecordFrames, block: Buffer, into: (bytes: Buffer) => void): void {
  for (let offset = record.start; offset < record.end;) {
    const size = Math.min(record.end - offset, block.length);
    readAll(source, block, size, offset);
    into(block.subarray(0, size));
    offset += size;
  }
}

function compact(file: string, records: Iterable<RecordFrames>, generation: number): void {
  const folder = nodeFolder(path.dirname(file));
  const name = path.basename(file);
  const temporary = temporaryFileName(name);
  try {
    usingFile(file, 'r', (source) => usingFile(path.join(path.dirname(file), temporary), 'wx', (target) => {
      const block = Buffer.allocUnsafe(BLOCK_BYTES);
      for (const record of records) streamRecord(source, record, block, (bytes) => writeAll(target, bytes));
      if (generation) writeFrame(target, fs.fstatSync(target).size, { kind: 'complete', generation }, EMPTY);
      fs.fsyncSync(target);
    }));
    folder.move(temporary, name);
  } catch (error) {
    try {
      folder.remove(temporary);
    } catch (error) {
      noted(error, 'removing the temporary index file');
      // Keep the replacement error if the temporary file is also held.
    }
    throw error;
  }
}

function readVectors(fd: number, record: RecordFrames, vectors: Float32Array): void {
  let offset = vectors.byteOffset;
  for (const part of record.parts) {
    const bytes = Buffer.from(vectors.buffer, offset, part.end - part.payload);
    readAll(fd, bytes, bytes.length, part.payload);
    if (!LITTLE_ENDIAN) bytes.swap32();
    offset += bytes.length;
  }
}

class VectorFile implements MeaningFile {
  private readonly rowBytes: number;
  private records: ReturnType<typeof scan>;
  private readonly cached = new Map<string, Float32Array>();
  private cachedBytes = 0;
  private writing = false;

  constructor(private readonly file: string, private readonly dimensions: number) {
    this.rowBytes = dimensions * FLOAT_BYTES;
    this.records = fs.existsSync(file) ? this.read() : { docs: new Map(), end: 0, sealBytes: 0, generation: 0 };
  }

  private read() {
    return usingFile(this.file, 'r', (fd) => scan(fd, this.rowBytes));
  }

  has(id: string): boolean { return this.records.docs.has(id); }
  rowCount(id: string): number | undefined { return this.records.docs.get(id)?.count; }
  get workFolder(): string { return path.dirname(this.file); }

  recordBytes(id: string): number | undefined {
    const record = this.records.docs.get(id);
    return record && record.end - record.start;
  }

  copyRecord(id: string, into: (bytes: Buffer) => void, block = Buffer.allocUnsafe(BLOCK_BYTES)): void {
    const record = this.records.docs.get(id);
    if (!record) throw new Error(`No committed meaning record for ${id}.`);
    withPublishedFile(this.file, 'r', undefined, (fd) => streamRecord(fd, record, block, into));
  }

  generation(): number { return this.records.generation; }
  releaseRows(): void {
    this.cached.clear();
    this.cachedBytes = 0;
  }

  private forget(id: string): void {
    this.cachedBytes -= this.cached.get(id)?.byteLength ?? 0;
    this.cached.delete(id);
  }

  begin(id: string) {
    if (this.writing) throw new Error('A meaning document is already being written.');
    const parts: Frame[] = [];
    const start = this.records.end;
    let end = start;
    let count = 0;
    let done = false;
    this.writing = true;
    return {
      append: (vectors: Float32Array) => {
        if (done || vectors.length % this.dimensions) throw new Error('Invalid meaning index row length.');
        if (!vectors.length) return;
        const view = Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength);
        const frameBytes = this.blockRows() * this.rowBytes;
        for (let offset = 0; offset < view.length; offset += frameBytes) {
          const slice = view.subarray(offset, offset + frameBytes);
          const bytes = LITTLE_ENDIAN ? slice : Buffer.from(slice).swap32();
          const frame = this.append(end, { id, kind: 'batch' }, bytes);
          parts.push(frame);
          end = frame.end;
        }
        count += vectors.length / this.dimensions;
      },
      commit: () => {
        if (done) throw new Error('The meaning document writer is closed.');
        end = this.append(end, { id, kind: 'commit', parts: parts.length }, EMPTY, true).end;
        this.records.docs.set(id, { parts, start, end, count });
        this.records.end = end;
        this.forget(id);
        done = true;
        this.writing = false;
      },
      cancel: () => {
        if (done) return;
        done = true;
        this.writing = false;
      },
    };
  }

  private append(start: number, header: Frame['header'], bytes: Buffer, flush = false): Frame {
    return usingFile(this.file, 'a+', (fd) => {
      if (fs.fstatSync(fd).size !== start) fs.ftruncateSync(fd, start);
      try {
        const frame = writeFrame(fd, start, header, bytes);
        if (flush) fs.fsyncSync(fd);
        return frame;
      } catch (error) {
        fs.ftruncateSync(fd, start);
        throw error;
      }
    });
  }

  markComplete(generation: number): void {
    if (this.writing) throw new Error('A meaning document is being written.');
    const frame = this.append(this.records.end, { kind: 'complete', generation }, EMPTY, true);
    this.records.end = frame.end;
    this.records.sealBytes += frame.end - frame.start;
    this.records.generation = generation;
  }

  async compact(liveIds: ReadonlySet<string>): Promise<boolean> {
    if (this.writing || !fs.existsSync(this.file)) return false;
    const live = [...this.records.docs].filter(([id]) => liveIds.has(id));
    const bytes = live.reduce((size, [, record]) => size + record.end - record.start, 0);
    if (bytes + this.records.sealBytes === fs.statSync(this.file).size) return false;
    compact(this.file, live.map(([, record]) => record), this.records.generation);
    this.records = this.read();
    for (const id of this.cached.keys()) if (!liveIds.has(id)) this.forget(id);
    return true;
  }

  rows(ids: ReadonlySet<string>): Iterable<Rows> {
    const documents = [...ids].flatMap((docId) => {
      const record = this.records.docs.get(docId);
      return record?.count ? [{ docId, record, cached: this.cached.get(docId) }] : [];
    });
    return this.scanRows(documents);
  }

  private *scanRows(documents: { docId: string; record: RecordFrames; cached?: Float32Array }[]): Iterable<Rows> {
    let fd: number | undefined;
    try {
      for (const { docId, record, cached } of documents) {
        if (cached) {
          yield { docId, vectors: cached };
          continue;
        }
        fd ??= open(this.file, 'r');
        const byteLength = record.count * this.rowBytes;
        const fitsCache = byteLength + this.cachedBytes <= control.limits.meaningCacheBytes;
        if (byteLength > control.limits.meaningCacheDocumentBytes || !fitsCache) {
          yield* this.streamRows(fd, docId, record);
          continue;
        }
        const vectors = new Float32Array(record.count * this.dimensions);
        readVectors(fd, record, vectors);
        // A put between pin and scan can replace the same id. Cache only the current records.
        if (this.records.docs.get(docId) === record) {
          this.cached.set(docId, vectors);
          this.cachedBytes += byteLength;
        }
        yield { docId, vectors };
      }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  private blockRows(): number {
    return Math.max(1, Math.floor(BLOCK_BYTES / this.rowBytes));
  }

  private *streamRows(fd: number, docId: string, record: RecordFrames): Iterable<Rows> {
    const vectors = new Float32Array(this.blockRows() * this.dimensions);
    for (const part of record.parts) {
      for (let offset = part.payload; offset < part.end;) {
        const size = Math.min(vectors.byteLength, part.end - offset);
        const bytes = Buffer.from(vectors.buffer, 0, size);
        readAll(fd, bytes, size, offset);
        if (!LITTLE_ENDIAN) bytes.swap32();
        yield { docId, vectors: vectors.subarray(0, size / FLOAT_BYTES) };
        offset += size;
      }
    }
  }

}

export async function openMeaningFile(
  file: string, dimensions: number, liveIds?: ReadonlySet<string>,
): Promise<MeaningFile> {
  if (!Number.isSafeInteger(dimensions) || dimensions < 1) throw new Error('Invalid meaning index dimensions.');
  const storage = new VectorFile(file, dimensions);
  if (liveIds) await storage.compact(liveIds);
  return storage;
}
