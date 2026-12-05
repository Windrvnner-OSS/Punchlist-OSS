import { type Duplex } from 'node:stream';
import { TextDecoder } from 'node:util';
import { z } from 'zod';

export const WIRE_VERSION = 3;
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

export async function handshake(peer: Duplex, frames: AsyncIterator<WireFrame>, local: Hello): Promise<Hello> {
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
