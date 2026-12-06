import type { Duplex } from 'node:stream';
import { fail, invalid, ok, type Result } from '../domain/result';
import { catalogJson } from './catalogPeer';
import { writeFrame, type WireFrame } from './socketFrames';

export type StopResult = Result<'alreadyStopping' | void>;

type Request = Extract<WireFrame, { kind: 'request' }>;

/** Keep the requesting peer until it can learn that the old host released its endpoint. */
export function hostStopPeer(shutdown: () => Promise<void>, closing: () => boolean) {
  let stopper: Duplex | undefined;
  let complete: ((result: Result<void>) => Promise<void>) | undefined;
  return {
    socket: () => stopper,
    async request(socket: Duplex, { id, payload, bytes }: Request) {
      const reply = (result: StopResult | null) =>
        writeFrame(socket, { kind: 'response', id, payload: catalogJson(result) });
      if (payload !== null || bytes !== undefined) return reply(fail(invalid('Host stop takes no input.')));
      if (stopper || closing()) return reply(ok('alreadyStopping'));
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
