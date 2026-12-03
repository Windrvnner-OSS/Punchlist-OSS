import { once } from 'node:events';
import { open, unlink } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';

async function report(value) {
  process.send(value);
  await once(process, 'message');
}

async function probe(endpoint) {
  return new Promise((resolve, reject) => {
    const peer = createConnection(endpoint);
    peer.once('error', (error) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve('absent');
      else reject(error);
    });
    peer.once('connect', () => {
      peer.destroy();
      resolve('live');
    });
  });
}

// Demonstrate that a connect probe cannot tell a paused owner from a dead one.
export async function measureLock(role, endpoint, lockPath) {
  if (role === 'lock-owner') {
    const lock = await open(lockPath, 'wx');
    await report('lock held');
    const server = createServer((peer) => peer.destroy());
    server.listen(endpoint);
    await once(server, 'listening');
    await report('listening');
    server.close();
    await lock.close();
    return;
  }
  try {
    const lock = await open(lockPath, 'wx');
    await lock.close();
    throw new Error('Expected to find an existing lockfile');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  await report(await probe(endpoint));
  // Deliberately unsafe baseline: both recoverers observed the previous owner before cleanup.
  try {
    await unlink(lockPath);
    const lock = await open(lockPath, 'wx');
    await lock.close();
    await report('replaced lock');
  } catch (error) {
    // Windows refuses to remove a lockfile the other recoverer holds open (EPERM or EBUSY); that is an outcome too.
    if (!['ENOENT', 'EEXIST', 'EPERM', 'EBUSY'].includes(error.code)) throw error;
    await report(error.code);
  }
}
