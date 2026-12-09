import type { Duplex } from 'node:stream';
import { notedUnless } from '../ports/errorNotes';

/** What a socket reports when the other end has gone: the connection ends, and nothing else went wrong. */
const PEER_GONE = [
  'EPIPE',
  'ECONNRESET',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_WRITE_AFTER_END',
];

/**
 * A failure on one peer's connection ends that connection only (#1739). A peer that is simply gone is expected; any
 * other failure (a malformed frame, a request that threw) is recorded before the connection ends.
 */
export function endPeer(socket: Duplex, error: unknown, what: string): void {
  notedUnless(error, what, ...PEER_GONE);
  socket.destroy();
}
