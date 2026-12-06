import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Server } from 'node:net';
import { basename, dirname, join } from 'node:path';
import type { Duplex } from 'node:stream';
import { restrictPipeToCurrentUser } from './windowsPipeAccess';

export interface LocalListener {
  close(released?: () => Promise<void>): Promise<void>;
}

export function connectLocal(endpoint: string): Promise<Duplex> {
  return new Promise((resolvePeer, reject) => {
    const peer = createConnection(endpoint);
    peer.once('error', reject);
    peer.once('connect', () => {
      peer.off('error', reject);
      // #1739: A host dropping the connection mid-handshake must fail the caller's read or write, not the process.
      peer.on('error', () => undefined);
      resolvePeer(peer);
    });
  });
}

function openServer(server: Server, endpoint: string): Promise<void> {
  return new Promise((ready, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      server.off('error', reject);
      ready();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((done, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else done();
    });
  });
}

async function privateDirectory(endpoint: string): Promise<void> {
  const directory = dirname(endpoint);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
    throw new Error('The socket requires a directory owned by the current user with mode 0700');
  }
}

async function removeStaleSocket(endpoint: string): Promise<void> {
  try {
    if (!(await lstat(endpoint)).isSocket()) throw new Error('The endpoint is not a socket');
    const peer = await connectLocal(endpoint);
    peer.destroy();
    throw Object.assign(new Error('The endpoint already has a listener'), { code: 'EADDRINUSE' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    if (code !== 'ECONNREFUSED') throw error;
    await unlink(endpoint);
  }
}

// #1739: A client that leaves abruptly raises 'error' on its peer. Without a listener that ends the host. The failure
// still reaches the code reading and writing the peer through its read and write results.
function surviving(accept: (peer: Duplex) => void): (peer: Duplex) => void {
  return (peer) => {
    peer.on('error', () => undefined);
    accept(peer);
  };
}

// #1739: A connection made before the pipe is restricted to the current user is dropped, never served.
async function listenWindowsPipe(endpoint: string, accept: (peer: Duplex) => void): Promise<LocalListener> {
  let restricted = false;
  const server = createServer(surviving((peer) => (restricted ? accept(peer) : peer.destroy())));
  await openServer(server, endpoint);
  try {
    await restrictPipeToCurrentUser(endpoint);
  } catch (error) {
    await closeServer(server);
    throw error;
  }
  restricted = true;
  return { close: (released) => releaseListener(server, released) };
}

/** Stop listening before notifying final peers, then wait for those connections to close. */
async function releaseListener(server: Server, released?: () => Promise<void>): Promise<void> {
  await Promise.all([closeServer(server), released?.()]);
}

export async function listenLocal(endpoint: string, accept: (peer: Duplex) => void): Promise<LocalListener> {
  if (process.platform === 'win32') return listenWindowsPipe(endpoint, accept);
  const server = createServer(surviving(accept));
  await privateDirectory(endpoint);

  // #1739: The kernel releases the abstract address on death, so stale cleanup has only one owner.
  // Another local user can reserve the name first and deny host startup.
  const ownership = createServer((peer) => peer.destroy());
  const path = join(await realpath(dirname(endpoint)), basename(endpoint));
  const key = createHash('sha256').update(path).digest('hex');
  await openServer(ownership, `\0punchlist-${key}`);
  try {
    await removeStaleSocket(path);
    await openServer(server, path);
    await chmod(path, 0o600);
  } catch (error) {
    if (server.listening) await closeServer(server);
    await closeServer(ownership);
    throw error;
  }
  return {
    close(released) {
      return releaseListener(server, async () => {
        await closeServer(ownership);
        await released?.();
      });
    },
  };
}
