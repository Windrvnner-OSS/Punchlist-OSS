import type { Duplex } from 'node:stream';
import type { Install } from '../../src/host/install';
import { installIdentity } from '../../src/host/ownership';
import { receivePublicHello } from '../../src/host/publicHello';
import { readPublicHostKey } from '../../src/host/publicHostKey';
import type { WireFrame } from '../../src/host/socketFrames';

export async function rawPublicHello(peer: Duplex, frames: AsyncIterator<WireFrame>, install: Install) {
  const installId = await installIdentity(install);
  return receivePublicHello(peer, frames, installId, (signal) => readPublicHostKey(install, installId, signal));
}
