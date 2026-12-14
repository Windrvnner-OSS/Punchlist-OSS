import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { control } from '../control';
import { validateHelloIdentity, WIRE_VERSION, writeFrame, type PublicHostHello, type WireFrame } from './socketFrames';

export type PublicProofHost = Pick<PublicHostHello, 'installId' | 'epoch' | 'build'> & { key: Buffer };
type ReadKey = () => Promise<Buffer>;

const timeoutError = () => Object.assign(new Error('Socket hello timed out'), { code: 'ETIMEDOUT' });
/** The proof refusal keeps what stopped the check (an unreadable key, or a bad proof) as its cause. */
const invalidProof = (cause?: unknown) =>
  new Error('Invalid public host proof.', cause === undefined ? undefined : { cause });

async function withinHelloDeadline<T>(exchange: () => Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(timeoutError()); }, control.timings.hostHello);
  });
  try {
    return await Promise.race([exchange(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function nextHello(frames: AsyncIterator<WireFrame>): Promise<WireFrame> {
  const { value, done } = await frames.next();
  // #1739: An endpoint that closes before hello is occupied but has no authorized ready peer.
  if (done) throw Object.assign(new Error('Peer closed before hello'), { code: 'EOF' });
  return value;
}

function proofFor(key: Buffer, challenge: string, host: Omit<PublicHostHello, 'proof'>): Buffer {
  return createHmac('sha256', key)
    .update(JSON.stringify([challenge, host.version, host.installId, host.epoch, host.build]))
    .digest();
}

/** Answers a client's hello and says whether it is a lifecycle client, which may only stop the host. */
export function answerPublicHello(peer: Duplex, frames: AsyncIterator<WireFrame>, host: PublicProofHost) {
  return withinHelloDeadline(async () => {
    const incoming = await nextHello(frames);
    if (incoming.kind !== 'publicClientHello') throw new Error('Expected a public client hello.');
    validateHelloIdentity(incoming, host.installId, incoming.lifecycle === true);
    const { installId, epoch, build } = host;
    const hello = { kind: 'publicHostHello', version: WIRE_VERSION, installId, epoch, build } as const;
    await writeFrame(peer, { ...hello, proof: proofFor(host.key, incoming.challenge, hello).toString('hex') });
    return incoming.lifecycle === true;
  });
}

/**
 * The hello deadline waits on the peer only. Reading the local key (on Windows a PowerShell start that a busy machine
 * can slow past it) runs after the host's hello arrived, outside the deadline.
 */
export async function receivePublicHello(
  peer: Duplex,
  frames: AsyncIterator<WireFrame>,
  installId: string,
  readKey: ReadKey,
  lifecycle?: true,
): Promise<PublicHostHello> {
  const challenge = randomBytes(32).toString('hex');
  const remote = await withinHelloDeadline(async () => {
    const [hello, writeFailure] = await Promise.all([
      nextHello(frames),
      writeFrame(peer, {
        kind: 'publicClientHello', version: WIRE_VERSION, installId, challenge, ...(lifecycle ? { lifecycle } : {}),
      })
        .then(() => null, (error: unknown) => error),
    ]);
    if (writeFailure) throw writeFailure;
    if (hello.kind !== 'publicHostHello') throw new Error('Expected a public host hello.');
    validateHelloIdentity(hello, installId, lifecycle === true);
    return hello;
  });
  const key = await readKey().catch((error: unknown) => { throw invalidProof(error); });
  const proof = Buffer.from(remote.proof, 'hex');
  const expected = proofFor(key, challenge, remote);
  if (proof.length !== expected.length || !timingSafeEqual(proof, expected)) throw invalidProof();
  return remote;
}
