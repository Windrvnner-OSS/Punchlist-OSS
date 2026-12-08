import type { Duplex } from 'node:stream';
import { ok, resultValue, type Result } from '../domain/result';
import type { Teardown } from './processLifecycle';
import type { LocalListener } from './localSocket';
import type { RunningHost } from './lifecycle';
import { endModelWork } from './modelShutdown';

interface TeardownParts {
  host: RunningHost;
  owner: LocalListener;
  peers: Set<Duplex>;
  replies: Set<Promise<void>>;
  /** The connection that asked `stop host`, if one did, which is answered last. */
  stopSocket: () => Duplex | undefined;
  finishStop: (result: Result<void>) => Promise<void>;
  /**
   * Whether replies in flight finish before the runtime closes: they do for a stop request, a signal and a fatal
   * error, so a reply that commits after sending success is not lost. The launcher's own message closes the runtime
   * at once and lets queued work drain inside it.
   */
  repliesFirst: () => boolean;
  /** Stop letting new connections in. */
  refuseNewPeers: () => void;
  modelWork: Parameters<typeof endModelWork>[0];
  failed: (error: unknown) => Result<never>;
}

/** Wait for every reply in flight, including ones that start while this waits. */
async function drainReplies(replies: Set<Promise<void>>) {
  while (replies.size > 0) await Promise.all([...replies]);
}

/**
 * The host's drain, the same for every way it ends (#2009): model work stops, replies in flight finish (a TeamFolder
 * reply can commit its folder after sending success), the runtime closes, peers go, and the endpoint is released.
 */
export function hostTeardown(parts: TeardownParts): Teardown {
  return async (step) => {
    const { host, owner, peers, replies, stopSocket } = parts;
    if (!stopSocket()) parts.refuseNewPeers();
    step('ending the model work');
    await endModelWork(parts.modelWork);
    step('the replies in flight');
    if (parts.repliesFirst()) await drainReplies(replies);
    step('closing the folder runtime');
    const drained = await host.close().then(ok, parts.failed);
    parts.refuseNewPeers();
    // #1739: Shutdown must not signal caller loss to a request that the host is still draining.
    for (const peer of peers) {
      if (peer !== stopSocket()) peer.destroy();
    }
    step('releasing the endpoint');
    await owner.close(() => parts.finishStop(drained)).catch((error) => {
      stopSocket()?.destroy();
      throw error;
    });
    resultValue(drained);
  };
}
