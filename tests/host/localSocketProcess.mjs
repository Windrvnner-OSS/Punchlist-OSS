import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Server } from 'node:net';
import { join } from 'node:path';
import { folderKeeper } from '../../src/host/folderKeeper';
import { resolveInstall } from '../../src/host/install';
import { connectLocal, listenLocal } from '../../src/host/localSocket';
import { ownershipEndpoint, startOwned } from '../../src/host/ownership';
import { readFrames, writeFrame } from '../../src/host/socketFrames';
import { answerPublicHello, receivePublicHello } from '../../src/host/publicHello';
import { measureLock } from './localSocketLockProbe.mjs';

const key = Buffer.alloc(32);
const [role, endpoint, barrier] = process.argv.slice(2);
const text = 'é漢🙂'.repeat(162_000);
assert.ok(Buffer.byteLength(text) >= 1_452_495);
const storage = Buffer.alloc(10 * 1024 * 1024 + 2);
for (let index = 0; index < storage.length; index++) {
  storage[index] = index % 251;
}
const bytes = storage.subarray(1, -1);

function pauseAfterOwnership() {
  const listen = Server.prototype.listen;
  // Delay the callback after the real abstract socket binds, before listenLocal can remove a stale endpoint.
  Server.prototype.listen = function (address, ready) {
    if (!address.startsWith('\0')) return listen.call(this, address, ready);
    Server.prototype.listen = listen;
    return listen.call(this, address, () => {
      const resumed = once(process, 'message');
      process.send('ownership held');
      void resumed.then(() => ready());
    });
  };
}

async function servePeer(peer) {
  const frames = readFrames(peer);
  await answerPublicHello(peer, frames, { installId: 'fixture', epoch: 'fixture-epoch', build: 'unbuilt', key });
  for await (const request of frames) {
    assert.equal(request.kind, 'request');
    assert.equal(request.method, 'catalog.stageFile');
    assert.deepEqual(request.payload, text);
    assert.deepEqual(Buffer.from(request.bytes), bytes);
    await writeFrame(peer, { kind: 'response', id: request.id, payload: text, bytes });
    await writeFrame(peer, { kind: 'response', id: 'completion', payload: null });
  }
}

async function runClient() {
  const peer = await connectLocal(endpoint);
  const frames = readFrames(peer);
  try {
    await receivePublicHello(peer, frames, 'fixture', async () => key);
    await writeFrame(peer, { kind: 'request', id: 'round-trip', method: 'catalog.stageFile', payload: text, bytes });
    const response = (await frames.next()).value;
    assert.equal(response.kind, 'response');
    assert.equal(response.id, 'round-trip');
    assert.deepEqual(response.payload, text);
    assert.deepEqual(Buffer.from(response.bytes), bytes);
    assert.deepEqual((await frames.next()).value, { kind: 'response', id: 'completion', payload: null });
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

async function reportAndWait(event) {
  const next = once(process, 'message');
  process.send(event);
  return (await next)[0];
}

async function runFolderSwitches(install) {
  const first = join(install.home, 'First shared folder');
  const second = join(install.home, 'Second shared folder');
  const broken = join(install.home, 'Broken shared folder');
  const keeper = folderKeeper({
    localPath: install.places().localPath,
    changed: () => undefined,
    start(folder) {
      if (folder === broken) throw new Error('repository open failed');
      return {
        folder,
        async close() {
          if (folder === first) await reportAndWait(snapshot());
        },
      };
    },
  });
  function snapshot() {
    return {
      active: keeper.backend()?.folder ?? null,
      saved: install.places().sharedPath,
    };
  }

  try {
    await reportAndWait(snapshot());
    assert.equal((await keeper.use(first)).ok, true);
    await reportAndWait(snapshot());
    assert.equal((await keeper.use(second)).ok, true);
    await reportAndWait(snapshot());
    const failed = await keeper.use(broken);
    assert.equal(failed.ok, false);
    assert.equal(failed.error.message, 'That folder can’t be used: repository open failed');
    await reportAndWait(snapshot());
  } finally {
    await keeper.drain();
  }
}

class InjectedStartupError extends Error {
  name = 'InjectedStartupError';
}

async function runOwned() {
  const { appData, env } = JSON.parse(endpoint);
  const install = resolveInstall({ appData, env });
  await reportAndWait(await ownershipEndpoint(install));
  if (barrier === 'ownership') pauseAfterOwnership();
  try {
    const { owner } = await startOwned(install, async () => {
      if (barrier === 'folders') return runFolderSwitches(install);
      if (await reportAndWait('startup entered') === 'fail') {
        throw new InjectedStartupError('repository open failed');
      }
    });
    await reportAndWait('started');
    await owner.close();
    process.send('closed');
  } catch (error) {
    if (error instanceof InjectedStartupError) {
      await reportAndWait(String(error));
      process.send('exiting failed starter');
    } else if (error.code === 'EADDRINUSE') {
      process.send(error.code);
    } else {
      throw error;
    }
  }
}

if (role.startsWith('lock-')) {
  await measureLock(role, endpoint, barrier);
} else if (role === 'owned') {
  await runOwned();
} else {
  if (barrier === 'ownership' || (barrier === 'recover' && process.platform === 'linux')) {
    pauseAfterOwnership();
  }
  if (barrier === 'recover') {
    const resumed = once(process, 'message');
    process.send('paused');
    await resumed;
  }
  if (role === 'host') await runHost();
  else await runClient();
}
process.disconnect?.();
