import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { expect, it, vi } from 'vitest';
import { BLOCK_BYTES, scanFrames, writeFrame } from '../../src/backend/meaningFrames';

it('writes 256 checksums over the exact frame bytes and skips a corrupt frame before a good one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meaning-frame-'));
  const filename = path.join(dir, 'frames');
  const fd = fs.openSync(filename, 'w+');
  try {
    const headerEnd = Buffer.byteLength('Punchlist meaning\0') + 8;
    const checksumEnd = headerEnd + 16;
    const frames = [];
    let start = 0;
    for (let index = 0; index < 256; index++) {
      const header = { id: `Café ${index}\n`, kind: 'batch' } as const;
      const payload = Buffer.alloc(index === 255 ? BLOCK_BYTES + 3 : index + 1, index);
      const frame = writeFrame(fd, start, header, payload);
      frames.push(frame);
      start = frame.end;
    }
    const bytes = fs.readFileSync(filename);
    for (const frame of frames) {
      const prefix = bytes.subarray(frame.start, frame.start + headerEnd);
      const contents = bytes.subarray(frame.start + checksumEnd, frame.end);
      const checksum = createHash('sha256').update(prefix).update(contents).digest().subarray(0, 16);
      expect(bytes.subarray(frame.start + headerEnd, frame.start + checksumEnd)).toEqual(checksum);
    }
    expect([...scanFrames(fd, 1)]).toEqual(frames);
    const first = frames[0];
    fs.writeSync(fd, Buffer.of(bytes[first.payload] ^ 255), 0, 1, first.payload);
    writeFrame(fd, start, { id: 'empty', kind: 'batch' }, Buffer.alloc(0));
    const note = vi.fn();
    installErrorNotes(note);
    try {
      expect([...scanFrames(fd, 1)]).toEqual(frames.slice(1));
      expect(note.mock.calls.map(([entry]) => entry.text)).toEqual([
        expect.stringContaining('checksum'), expect.stringContaining('payload length'),
      ]);
    } finally {
      installErrorNotes(undefined);
    }
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
