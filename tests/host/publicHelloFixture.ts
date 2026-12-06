import { once } from 'node:events';
import type { Duplex } from 'node:stream';
import { control } from '../../src/control';
import type { Install } from '../../src/host/install';
import { connectLocal } from '../../src/host/localSocket';
import { installIdentity } from '../../src/host/ownership';
import { receivePublicHello } from '../../src/host/publicHello';
import { readPublicHostKey } from '../../src/host/publicHostKey';
import type { WireFrame } from '../../src/host/socketFrames';

export async function rawPublicHello(peer: Duplex, frames: AsyncIterator<WireFrame>, install: Install) {
  const installId = await installIdentity(install);
  return receivePublicHello(peer, frames, installId, (signal) => readPublicHostKey(install, installId, signal));
}

export async function waitForQuietPublicPeerToClose(endpoint: string) {
  const peer = await connectLocal(endpoint);
  try {
    const closed = once(peer, 'close', { signal: AbortSignal.timeout(control.timings.hostHello + 2_000) });
    peer.resume();
    await closed;
  } finally {
    peer.destroy();
  }
}
