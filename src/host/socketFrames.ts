import { type Duplex } from 'node:stream';
import { TextDecoder } from 'node:util';
import { z } from 'zod';

// Version 6 uses proof-bearing public hellos, removes GUI-only requests and events, and adds the request-scoped
// sign-in wait frame and the lifecycle hello that stops a host of another version (#1882, #1884, #1739).
export const WIRE_VERSION = 6;
export const MAX_HELLO_BYTES = 4 * 1024;
export const FILE_CHUNK_BYTES = 32 * 1024 * 1024;
// #1884: Fits one staged chunk in base64 plus the request envelope.
export const MAX_FRAME_BYTES = 48 * 1024 * 1024;
export const catalogMethods = ['catalog.describe', 'catalog.dispatch', 'catalog.confirm', 'catalog.stageFile'] as const;
export const wirePayload = z.json();

const payloadFields = {
  payload: wirePayload,
  bytes: z.base64().optional(),
};

const helloIdentity = {
  version: z.number().int().positive(),
  installId: z.string().min(1),
};

const hello = z.strictObject({
  kind: z.literal('hello'),
  ...helloIdentity,
  epoch: z.string().min(1).nullable(),
});
export type Hello = z.infer<typeof hello>;

const proofBytes = z.string().length(64).regex(/^[a-f0-9]+$/);
const publicHostHello = z.strictObject({
  kind: z.literal('publicHostHello'),
  ...helloIdentity,
  epoch: z.string().min(1),
  /** #1958: the host's build (`hostBuildId`), so a client can tell a host left running from another build */
  build: z.string().min(1),
  proof: proofBytes,
});
export type PublicHostHello = z.infer<typeof publicHostHello>;

const envelope = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('publicClientHello'),
    ...helloIdentity,
    challenge: proofBytes,
    // Only host.stop uses this stable form: the host checks the install, not the wire version (#1739).
    lifecycle: z.literal(true).optional(),
  }),
  publicHostHello,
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

export function validateHelloIdentity(
  remote: Pick<Hello, 'version' | 'installId'>, installId: string, lifecycle = false,
): void {
  if (!lifecycle && remote.version !== WIRE_VERSION) throw new Error('Incompatible socket wire version');
  if (remote.installId !== installId) throw new Error('Incompatible install identity');
}

export function validateHello(input: unknown, local: Hello): Hello {
  const remote = hello.parse(input);
  validateHelloIdentity(remote, local.installId);
  if ((local.epoch === null) === (remote.epoch === null)) throw new Error('Invalid hello epoch');
  return remote;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function decode(parts: Buffer[]): WireFrame {
  const frame = envelope.parse(JSON.parse(utf8.decode(Buffer.concat(parts))));
  if ('bytes' in frame && frame.bytes !== undefined) {
    return { ...frame, bytes: Buffer.from(frame.bytes, 'base64') };
  }
  return frame as WireFrame;
}

type FrameName = 'hello' | 'frame';

/** Check each segment before retaining it, including when a frame spans multiple chunks (#1884). */
function afterSegment(remaining: number | undefined, size: number, name: FrameName): number | undefined {
  if (remaining === undefined) return undefined;
  const left = remaining - size;
  if (left < 0) throw new Error(`Socket ${name} exceeds the byte allowance`);
  return left;
}

/** Frame allowances count bytes before LF (#1884). */
export async function* readFrames(
  peer: Duplex, firstFrameBytes?: number, frameBytes?: number,
): AsyncGenerator<WireFrame> {
  let parts: Buffer[] = [];
  let name: FrameName = firstFrameBytes === undefined ? 'frame' : 'hello';
  let remaining = firstFrameBytes ?? frameBytes;
  for await (const chunk of peer) {
    const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < bytes.length) {
      const lf = bytes.indexOf(10, start);
      const end = lf === -1 ? bytes.length : lf;
      remaining = afterSegment(remaining, end - start, name);
      parts.push(bytes.subarray(start, end));
      if (lf === -1) break;
      name = 'frame';
      remaining = frameBytes;
      yield decode(parts);
      parts = [];
      start = end + 1;
    }
  }
  if (parts.length) throw new Error('Incomplete socket frame');
}
