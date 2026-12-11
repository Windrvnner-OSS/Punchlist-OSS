import { beginSha256, type Sha256Digest } from '../domain/sha256';
import fs from 'node:fs';
import { expected } from '../domain/errors';
import { noted } from '../ports/errorNotes';

const MAGIC = Buffer.from('Punchlist meaning\x00');
const DIGEST_BYTES = 16;
const PREFIX_BYTES = MAGIC.length + 8 + DIGEST_BYTES;
export const BLOCK_BYTES = 64 * 1024;

type Header = { id: string; kind: 'batch' | 'commit'; parts?: number } | { kind: 'complete'; generation: number };

export interface Frame {
  start: number;
  payload: number;
  end: number;
  header: Header;
}

export function readAll(fd: number, bytes: Buffer, length: number, position: number): void {
  for (let offset = 0; offset < length;) {
    const read = fs.readSync(fd, bytes, offset, length - offset, position + offset);
    if (!read) throw new Error('Unexpected end of meaning index.');
    offset += read;
  }
}

export function writeAll(fd: number, bytes: Buffer): void {
  for (let offset = 0; offset < bytes.length;) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
    if (!written) throw new Error('Could not write meaning index.');
    offset += written;
  }
}

function beginFrameDigest(prefix: Buffer, metadata: Buffer): Sha256Digest {
  const hash = beginSha256();
  hash.update(prefix.subarray(0, MAGIC.length + 8));
  hash.update(metadata);
  return hash;
}

export function writeFrame(fd: number, start: number, header: Header, bytes: Buffer): Frame {
  const metadata = Buffer.from(JSON.stringify(header));
  const prefix = Buffer.alloc(PREFIX_BYTES);
  MAGIC.copy(prefix);
  prefix.writeUInt32LE(metadata.length, MAGIC.length);
  prefix.writeUInt32LE(bytes.length, MAGIC.length + 4);
  const hash = beginFrameDigest(prefix, metadata);
  hash.update(bytes);
  prefix.set(hash.digest('raw', DIGEST_BYTES), MAGIC.length + 8);
  writeAll(fd, prefix);
  writeAll(fd, metadata);
  writeAll(fd, bytes);
  const payload = start + prefix.length + metadata.length;
  return { start, payload, end: payload + bytes.length, header };
}

function parseHeader(metadata: Buffer): Header | undefined {
  try {
    const header = JSON.parse(metadata.toString('utf8')) as Header | null;
    if (header?.kind === 'complete') {
      if (Number.isSafeInteger(header.generation) && header.generation > 0) return header;
    } else if (header && typeof header.id === 'string') {
      if (header.kind === 'batch') return header;
      if (header.kind === 'commit' && Number.isSafeInteger(header.parts) && (header.parts ?? -1) >= 0) return header;
    }
  } catch (error) {
    expected(error, SyntaxError);
    noted(error, 'reading a meaning index frame header');
    return;
  }
  noted(new Error('Invalid meaning index header'), 'reading a meaning index frame header');
}

function nextMagic(fd: number, start: number, length: number, scratch: Buffer): number {
  for (let offset = start; offset + MAGIC.length <= length;) {
    const size = Math.min(scratch.length, length - offset);
    readAll(fd, scratch, size, offset);
    const found = scratch.subarray(0, size).indexOf(MAGIC);
    if (found >= 0) return offset + found;
    offset += size - MAGIC.length + 1;
  }
  return length;
}

function rejectedFrame(start: number, reason: string): undefined {
  noted(new Error(reason), `reading the meaning index frame at byte ${start}`);
  return undefined;
}

function readFrame(fd: number, start: number, length: number, scratch: Buffer, rowBytes: number): Frame | undefined {
  if (start + PREFIX_BYTES > length) return;
  const prefix = Buffer.allocUnsafe(PREFIX_BYTES);
  readAll(fd, prefix, prefix.length, start);
  if (!prefix.subarray(0, MAGIC.length).equals(MAGIC)) return;
  const metadataBytes = prefix.readUInt32LE(MAGIC.length);
  const vectorBytes = prefix.readUInt32LE(MAGIC.length + 4);
  const payload = start + PREFIX_BYTES + metadataBytes;
  const end = payload + vectorBytes;
  // The writer uses content ids and short record kinds. Reject corrupt lengths before allocating.
  if (end > length) return;
  if (metadataBytes > scratch.length || vectorBytes % rowBytes) {
    return rejectedFrame(start, 'Invalid frame lengths');
  }
  const metadata = scratch.subarray(0, metadataBytes);
  readAll(fd, metadata, metadataBytes, start + PREFIX_BYTES);
  const header = parseHeader(metadata);
  if (!header) return;
  if (header.kind === 'batch' ? !vectorBytes : !!vectorBytes) {
    return rejectedFrame(start, 'Invalid frame payload length');
  }
  const hash = beginFrameDigest(prefix, metadata);
  for (let offset = payload; offset < end;) {
    const size = Math.min(scratch.length, end - offset);
    readAll(fd, scratch, size, offset);
    hash.update(scratch.subarray(0, size));
    offset += size;
  }
  if (!prefix.subarray(MAGIC.length + 8).equals(hash.digest('raw', DIGEST_BYTES))) {
    return rejectedFrame(start, 'Invalid frame checksum');
  }
  return { start, payload, end, header };
}

export function* scanFrames(fd: number, rowBytes: number): Iterable<Frame> {
  const length = fs.fstatSync(fd).size;
  const scratch = Buffer.allocUnsafe(BLOCK_BYTES);
  let offset = 0;
  while (offset < length) {
    const frame = readFrame(fd, offset, length, scratch, rowBytes);
    if (!frame) {
      offset = nextMagic(fd, offset + 1, length, scratch);
      continue;
    }
    yield frame;
    offset = frame.end;
  }
}
