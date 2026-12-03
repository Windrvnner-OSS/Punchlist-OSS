import assert from 'node:assert/strict';
import { once } from 'node:events';
import { measureLock } from './localSocketLockProbe.mjs';
import { connectLocal, listenLocal } from '../../src/host/localSocket';
import { readFrames, writeFrame, WIRE_VERSION } from '../../src/host/socketFrames';

const [role, endpoint, barrier] = process.argv.slice(2);
const hello = { kind: 'hello', version: WIRE_VERSION };
const text = 'é漢🙂'.repeat(162_000);
assert.ok(Buffer.byteLength(text) >= 1_452_495);
const storage = Buffer.alloc(10 * 1024 * 1024 + 2);
for (let index = 0; index < storage.length; index++) {
  storage[index] = index % 251;
}
const bytes = storage.subarray(1, -1);

async function handshake(peer, frames) {
  await writeFrame(peer, hello);
  assert.deepEqual((await frames.next()).value, hello);
}

async function servePeer(peer) {
  const frames = readFrames(peer);
  await handshake(peer, frames);
  for await (const request of frames) {
    assert.equal(request.kind, 'request');
    assert.equal(request.method, 'call');
    assert.deepEqual(request.payload, text);
    assert.deepEqual(Buffer.from(request.bytes), bytes);
    await writeFrame(peer, { kind: 'response', id: request.id, payload: text, bytes });
    await writeFrame(peer, { kind: 'event', topic: 'done', payload: null });
  }
}

async function runClient() {
  const peer = await connectLocal(endpoint);
  const frames = readFrames(peer);
  try {
    await handshake(peer, frames);
    await writeFrame(peer, { kind: 'request', id: 'round-trip', method: 'call', payload: text, bytes });
    const response = (await frames.next()).value;
    assert.equal(response.kind, 'response');
    assert.equal(response.id, 'round-trip');
    assert.deepEqual(response.payload, text);
    assert.deepEqual(Buffer.from(response.bytes), bytes);
    assert.deepEqual((await frames.next()).value, { kind: 'event', topic: 'done', payload: null });
    process.send('exchanged');
    await once(process, 'message');
  } finally {
    peer.destroy();
  }
}

async function runHost() {
  try {
    const listener = await listenLocal(endpoint, (peer) => {
      void servePeer(peer).catch((error) => {
        if (error.code !== 'ECONNRESET') console.error(error);
        peer.destroy();
      });
    });
    if (process.send) {
      process.send('listening');
      await once(process, 'message');
    } else {
      console.log(`listening: ${endpoint}`);
      await once(process, 'SIGINT');
    }
    await listener.close();
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    process.send('occupied');
  }
}

if (role.startsWith('lock-')) {
  await measureLock(role, endpoint, barrier);
} else {
  if (barrier) {
    process.send('paused');
    await once(process, 'message');
  }
  if (role === 'host') await runHost();
  else await runClient();
}
process.disconnect?.();
