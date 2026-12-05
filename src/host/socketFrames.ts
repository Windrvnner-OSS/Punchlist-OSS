import { type Duplex } from 'node:stream';
import { TextDecoder } from 'node:util';
import { z } from 'zod';
import { control } from '../control';

export const WIRE_VERSION = 3;
export const MAX_HELLO_BYTES = 4 * 1024;
export const FILE_CHUNK_BYTES = 32 * 1024 * 1024;
export const catalogMethods = ['catalog.describe', 'catalog.dispatch', 'catalog.confirm', 'catalog.stageFile'] as const;
export const requestMethods = ['describe', 'call', 'on', ...catalogMethods] as const;

export function isCatalogMethod(method: string): method is typeof catalogMethods[number] {
  return catalogMethods.some((name) => name === method);
}

export const wirePayload = z.json();

const payloadFields = {
  payload: wirePayload,
  bytes: z.base64().optional(),
};

const hello = z.strictObject({
  kind: z.literal('hello'),
  version: z.number().int().positive(),
  installId: z.string().min(1),
  epoch: z.string().min(1).nullable(),
});
export type Hello = z.infer<typeof hello>;

const envelope = z.discriminatedUnion('kind', [
  hello,
  z.strictObject({
    kind: z.literal('request'),
    id: z.string().min(1),
    method: z.enum(requestMethods),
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

export function validateHello(input: unknown, local: Hello): Hello {
  const remote = hello.parse(input);
  if (remote.version !== WIRE_VERSION) throw new Error('Incompatible socket wire version');
  if (remote.installId !== local.installId) throw new Error('Incompatible install identity');
  if ((local.epoch === null) === (remote.epoch === null)) throw new Error('Invalid hello epoch');
  return remote;
}

async function exchangeHello(peer: Duplex, frames: AsyncIterator<WireFrame>, local: Hello): Promise<Hello> {
  const incoming = frames.next();
  const [{ value, done }, written] = await Promise.all([
    incoming,
    writeFrame(peer, local).then(() => null, (error: unknown) => error),
  ]);
  // #1739: An endpoint that closes before hello is occupied but has no authorized ready peer.
  if (done) throw Object.assign(new Error('Peer closed before hello'), { code: 'EOF' });
  if (written) throw written;
  return validateHello(value, local);
}

export async function handshake(peer: Duplex, frames: AsyncIterator<WireFrame>, local: Hello): Promise<Hello> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('Socket hello timed out'), { code: 'ETIMEDOUT' }));
    }, control.timings.hostHello);
  });
  try {
    return await Promise.race([exchangeHello(peer, frames, local), deadline]);
  } finally {
    clearTimeout(timer);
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

/** Each JSON envelope ends at LF. Only the public hello has a frame allowance (#1884). */
export async function* readFrames(peer: Duplex, firstFrameBytes?: number): AsyncGenerator<WireFrame> {
  let parts: Buffer[] = [];
  let remaining = firstFrameBytes;
  for await (const chunk of peer) {
    const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < bytes.length) {
      const lf = bytes.indexOf(10, start);
      const end = lf === -1 ? bytes.length : lf;
      if (remaining !== undefined) {
        remaining -= end - start;
        if (remaining < 0) throw new Error('Socket hello exceeds the byte allowance');
      }
      parts.push(bytes.subarray(start, end));
      if (lf === -1) break;
      remaining = undefined;
      yield decode(parts);
      parts = [];
      start = end + 1;
    }
  }
  if (parts.length) throw new Error('Incomplete socket frame');
}
