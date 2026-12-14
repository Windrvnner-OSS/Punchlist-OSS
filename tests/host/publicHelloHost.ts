import { createHmac } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { writeFrame, type WireFrame } from '../../src/host/socketFrames';

/**
 * A stand-in host that answers a public client hello with its own epoch and wire version, proved with the install's
 * published key (a test publishes it once, as a host does at start). Real hosts always answer with their own version; this one lets a test stand in for another build.
 */
export async function answerAsHost(
  key: Buffer, installId: string, server: Duplex, frames: AsyncIterator<WireFrame>,
  host: { epoch: string; version: number },
) {
  const { value } = await frames.next();
  if (value?.kind !== 'publicClientHello') throw new Error('Expected a public client hello');
  const { version, epoch } = host;
  const hello = { kind: 'publicHostHello', version, installId, epoch, build: 'unbuilt' } as const;
  const proof = createHmac('sha256', key)
    .update(JSON.stringify([value.challenge, hello.version, installId, hello.epoch, hello.build]))
    .digest('hex');
  await writeFrame(server, { ...hello, proof });
  return value;
}
