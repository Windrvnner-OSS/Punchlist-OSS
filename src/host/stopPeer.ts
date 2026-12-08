import type { Duplex } from 'node:stream';
import { fail, invalid, ok, type Result } from '../domain/result';
import { catalogJson } from './catalogPeer';
import { writeFrame, type WireFrame } from './socketFrames';

export type StopResult = Result<'alreadyStopping' | void>;

type Request = Extract<WireFrame, { kind: 'request' }>;

/**
 * Keep every requesting peer until it can learn that the old host released its endpoint: the first stop starts the
 * shutdown, a later one waits for the same release and is answered `alreadyStopping` then.
 */
export function hostStopPeer(shutdown: () => Promise<void>, closing: () => boolean) {
  let stopper: Duplex | undefined;
  let complete: ((result: Result<void>) => Promise<void>) | undefined;
  let finished = false;
  const waiting = new Map<Duplex, () => Promise<void>>();
  return {
    socket: () => stopper,
    /** a peer that asked to stop the host and is kept until the endpoint is released */
    holds: (socket: Duplex) => socket === stopper || waiting.has(socket),
    /** the stopping peers, when the shutdown failed: none is left waiting for an answer that will not come */
    destroyHeld() {
      stopper?.destroy();
      for (const socket of waiting.keys()) socket.destroy();
    },
    async request(socket: Duplex, { id, payload, bytes }: Request) {
      const reply = (result: StopResult | null) =>
        writeFrame(socket, { kind: 'response', id, payload: catalogJson(result) });
      if (payload !== null || bytes !== undefined) return reply(fail(invalid('Host stop takes no input.')));
      if (finished || (!stopper && closing())) return reply(ok('alreadyStopping'));
      if (stopper) {
        waiting.set(socket, () => reply(ok('alreadyStopping')));
        return;
      }
      stopper = socket;
      complete = reply;
      try {
        await reply(null);
      } finally {
        // Neither the acknowledgment nor teardown occupies a folder runtime admission.
        await shutdown();
      }
    },
    async finish(result: Result<void>) {
      finished = true;
      for (const [socket, answer] of waiting) {
        try {
          if (!socket.destroyed) await answer();
        } catch {
          // a waiting peer that is gone must not keep the first stopper from its answer
        } finally {
          socket.end();
        }
      }
      waiting.clear();
      if (!stopper || !complete) return;
      try {
        if (!stopper.destroyed) await complete(result);
      } finally {
        stopper.end();
        complete = undefined;
      }
    },
  };
}
