import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { control } from '../control';
import { validateHelloIdentity, WIRE_VERSION, writeFrame, type PublicHostHello, type WireFrame } from './socketFrames';

export type PublicProofHost = Pick<PublicHostHello, 'installId' | 'epoch'> & { key: Buffer };
type ReadKey = (signal: AbortSignal) => Promise<Buffer>;

const timeoutError = () => Object.assign(new Error('Socket hello timed out'), { code: 'ETIMEDOUT' });
/** The proof refusal keeps what stopped the check (an unreadable key, or the deadline) as its cause. */
const invalidProof = (cause?: unknown) =>
  new Error('Invalid public host proof.', cause === undefined ? undefined : { cause });

async function withinHelloDeadline<T>(
  exchange: (signal: AbortSignal) => Promise<T>,
  timeout: () => Error = timeoutError,
) {
  const pending = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(timeout());
      pending.abort();
    }, control.timings.hostHello);
  });
  try {
    return await Promise.race([exchange(pending.signal), deadline]);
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
    .update(JSON.stringify([challenge, host.version, host.installId, host.epoch]))
    .digest();
}

/** Answers a client's hello and says whether it is a lifecycle client, which may only stop the host. */
export function answerPublicHello(peer: Duplex, frames: AsyncIterator<WireFrame>, host: PublicProofHost) {
  return withinHelloDeadline(async () => {
    const incoming = await nextHello(frames);
    if (incoming.kind !== 'publicClientHello') throw new Error('Expected a public client hello.');
    validateHelloIdentity(incoming, host.installId, incoming.lifecycle === true);
    const { installId, epoch } = host;
    const hello = { kind: 'publicHostHello', version: WIRE_VERSION, installId, epoch } as const;
    await writeFrame(peer, { ...hello, proof: proofFor(host.key, incoming.challenge, hello).toString('hex') });
    return incoming.lifecycle === true;
  });
}

export function receivePublicHello(
  peer: Duplex,
  frames: AsyncIterator<WireFrame>,
  installId: string,
  readKey: ReadKey,
  lifecycle?: true,
): Promise<PublicHostHello> {
  let verifying = false;
  return withinHelloDeadline(async (signal) => {
    const challenge = randomBytes(32).toString('hex');
    const [remote, writeFailure] = await Promise.all([
      nextHello(frames),
      writeFrame(peer, {
        kind: 'publicClientHello', version: WIRE_VERSION, installId, challenge, ...(lifecycle ? { lifecycle } : {}),
      })
        .then(() => null, (error: unknown) => error),
    ]);
    if (writeFailure) throw writeFailure;
    if (remote.kind !== 'publicHostHello') throw new Error('Expected a public host hello.');
    validateHelloIdentity(remote, installId, lifecycle === true);
    verifying = true;
    const key = await readKey(signal).catch((error: unknown) => { throw invalidProof(error); });
    const proof = Buffer.from(remote.proof, 'hex');
    const expected = proofFor(key, challenge, remote);
    if (proof.length !== expected.length || !timingSafeEqual(proof, expected)) throw invalidProof();
    return remote;
  }, () => verifying ? invalidProof(timeoutError()) : timeoutError());
}
