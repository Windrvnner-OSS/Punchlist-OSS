import { type Duplex } from 'node:stream';
import { TextDecoder } from 'node:util';
import { z } from 'zod';

// Version 6 adds the request-scoped sign-in wait frame.
export const WIRE_VERSION = 6;
export const catalogMethods = ['catalog.describe', 'catalog.dispatch', 'catalog.confirm', 'catalog.stageFile'] as const;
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
    method: z.enum([...catalogMethods, 'host.stop']),
    ...payloadFields,
  }),
  z.strictObject({ kind: z.literal('waitingForSignIn'), id: z.string().min(1) }),
  z.strictObject({ kind: z.literal('response'), id: z.string().min(1), ...payloadFields }),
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

function validatePeer(input: unknown, local: Hello): Hello {
  const remote = hello.parse(input);
  if (remote.installId !== local.installId) throw new Error('Incompatible install identity');
  if ((local.epoch === null) === (remote.epoch === null)) throw new Error('Invalid hello epoch');
  return remote;
}

export function validateHello(input: unknown, local: Hello): Hello {
  const remote = validatePeer(input, local);
  if (remote.version !== local.version) throw new Error('Incompatible socket wire version');
  return remote;
}

function requireHello({ value, done }: IteratorResult<WireFrame>) {
  // #1739: An endpoint that closes before hello is occupied but has no authorized ready peer.
  if (done) throw Object.assign(new Error('Peer closed before hello'), { code: 'EOF' });
  return value;
}

export async function handshake(
  peer: Duplex, frames: AsyncIterator<WireFrame>, local: Hello, mode?: 'lifecycle',
): Promise<Hello> {
  if (mode === 'lifecycle') {
    // Only host.stop uses the stable envelope. Check the install before echoing the host's version (#1739).
    const remote = validatePeer(requireHello(await frames.next()), local);
    await writeFrame(peer, { ...local, version: remote.version });
    return remote;
  }
  const incoming = frames.next();
  const [received, written] = await Promise.all([
    incoming,
    writeFrame(peer, local).then(() => null, (error: unknown) => error),
  ]);
  const remote = requireHello(received);
  if (written) throw written;
  return validateHello(remote, local);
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
