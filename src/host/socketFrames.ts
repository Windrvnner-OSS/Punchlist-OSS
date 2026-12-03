import { type Duplex } from 'node:stream';
import { TextDecoder } from 'node:util';
import { z } from 'zod';

export const WIRE_VERSION = 1;

const payloadFields = {
  payload: z.json(),
  bytes: z.base64().optional(),
};

const envelope = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('hello'), version: z.number().int().positive() }),
  z.strictObject({
    kind: z.literal('request'),
    id: z.string().min(1),
    method: z.enum(['describe', 'call', 'on']),
    ...payloadFields,
  }),
  z.strictObject({ kind: z.literal('response'), id: z.string().min(1), ...payloadFields }),
  z.strictObject({ kind: z.literal('event'), topic: z.string().min(1), ...payloadFields }),
]);

type Envelope = z.infer<typeof envelope>;
type WithBytes<Frame> = Frame extends { bytes?: string }
  ? Omit<Frame, 'bytes'> & { bytes?: Uint8Array }
  : Frame;
export type WireFrame = WithBytes<Envelope>;

export function writeFrame(peer: Duplex, frame: WireFrame): Promise<void> {
  const encoded = 'bytes' in frame && frame.bytes !== undefined
    ? { ...frame, bytes: Buffer.from(frame.bytes).toString('base64') }
    : frame;
  const line = JSON.stringify(envelope.parse(encoded));
  return new Promise((resolve, reject) => {
    peer.write(`${line}\n`, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export async function handshake(peer: Duplex, frames: AsyncIterator<WireFrame>): Promise<void> {
  await writeFrame(peer, { kind: 'hello', version: WIRE_VERSION });
  const { value, done } = await frames.next();
  if (done || value.kind !== 'hello' || value.version !== WIRE_VERSION) {
    throw new Error('Incompatible socket wire version');
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function decode(parts: Buffer[]): WireFrame {
  const frame = envelope.parse(JSON.parse(utf8.decode(Buffer.concat(parts))));
  if ('bytes' in frame && frame.bytes !== undefined) {
    return { ...frame, bytes: Buffer.from(frame.bytes, 'base64') };
  }
  return frame as WireFrame;
}

/** Each JSON envelope ends at LF. JSON escapes any LF in its strings. */
export async function* readFrames(peer: Duplex): AsyncGenerator<WireFrame> {
  let parts: Buffer[] = [];
  for await (const chunk of peer) {
    const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      parts.push(bytes.subarray(start, end));
      yield decode(parts);
      parts = [];
      start = end + 1;
    }
    if (start < bytes.length) parts.push(bytes.subarray(start));
  }
  if (parts.length) throw new Error('Incomplete socket frame');
}
