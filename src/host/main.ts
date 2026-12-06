import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import os from 'node:os';
import { libreOfficeConverter } from '../backend/convert';
import { validateKey } from '../backend/keyCheck';
import { tokenHolder } from '../backend/signInToken';
import { assertControl, control } from '../control';
import { errorText, failedWith, ok, resultValue, type Result } from '../domain/result';
import { catalogJson, createCatalogPeer } from './catalogPeer';
import { accountSignInOn, chatgptHost } from './chatgptHostSignIn';
import { memorySession } from './chatgptSession';
import { hostAccount } from './hostAccount';
import { hostKeyProbe, hostModelOptions, realBuild } from './hostModel';
import { hostSetup } from './hostSetup';
import { hostSignIn } from './hostSignIn';
import { startHost, type RunningHost } from './lifecycle';
import { hostMeaning } from './meaningWorkerClient';
import { hostServices } from './runtime';
import { inTouchWith, machineIdentity } from './platform';
import { resolveInstall, type Install } from './install';
import { installIdentity, startOwned } from './ownership';
import { answerPublicHello, type PublicProofHost } from './publicHello';
import { publishPublicHostKey } from './publicHostKey';
import {
  MAX_FRAME_BYTES, MAX_HELLO_BYTES, readFrames, WIRE_VERSION, writeFrame, type Hello, type WireFrame,
} from './socketFrames';

const requestFailed = (error: unknown) => failedWith('The Punchlist host request failed', error);

function reportFolderSwitch(result: Result<void>) {
  if (!result.ok) process.stderr.write(`${result.error.message}\n`);
}

async function publicPeer(
  socket: Duplex, local: PublicProofHost, host: RunningHost, setup: ReturnType<typeof hostSetup>,
) {
  const peer = new AbortController();
  const detach = () => peer.abort();
  socket.once('close', detach);
  socket.once('end', detach);
  socket.on('error', detach);
  const catalog = createCatalogPeer(peer.signal);
  // #1739: With no runtime yet (a fresh install), only the setup commands answer.
  const settingUp = () => host.inSetup() || setup.busy();

  function receive(frame: Extract<WireFrame, { kind: 'request' }>) {
    return host.withReply(async () => {
      const { id, method, payload, bytes } = frame;
      const result = settingUp()
        ? await setup({ method, payload, bytes }, peer.signal).then(ok, requestFailed)
        : await host.accept(async (runtime) => ok(await catalog(runtime, { method, payload, bytes })), peer.signal)
          .catch(requestFailed);
      if (peer.signal.aborted) return false;
      await writeFrame(socket, { kind: 'response', id, payload: catalogJson(result.ok ? result.value : result) });
      return result.ok && result.value.ok;
    }).then(reportFolderSwitch);
  }

  try {
    const frames = readFrames(socket, MAX_HELLO_BYTES, MAX_FRAME_BYTES);
    await answerPublicHello(socket, frames, local);
    for await (const frame of frames) {
      if (frame.kind !== 'request') break;
      // #1739: Continue reading so disconnect can retire the peer while an admitted request is waiting.
      void receive(frame).catch(() => socket.destroy());
    }
  } catch {
    // #1739: Malformed frames and disconnected peers end only this connection.
  } finally {
    detach();
    socket.destroy();
  }
}

async function publicPeerHandler(
  install: Install, local: Pick<PublicProofHost, 'installId' | 'epoch'>, host: RunningHost,
  setup: ReturnType<typeof hostSetup>, peers: Set<Duplex>,
) {
  const proof = { ...local, key: await publishPublicHostKey(install, local.installId) };
  return (peer: Duplex) => {
    peers.add(peer);
    peer.once('close', () => peers.delete(peer));
    void publicPeer(peer, proof, host, setup);
  };
}

// The launcher can disconnect after hello without stopping the host. Only an explicit shutdown drains it.
function bindBootstrap(shutdown: () => Promise<void>) {
  const detach = () => process.off('message', receive);
  const receive = (message: unknown) => {
    if (message !== 'shutdown') return;
    detach();
    if (process.connected) process.disconnect?.();
    void shutdown().catch(reportFailure);
  };
  process.on('message', receive);
  process.on('error', detach);
  process.once('disconnect', detach);
}

function reportFailure(error: unknown) {
  const message = errorText(error);
  const code = (error as NodeJS.ErrnoException).code;
  process.exitCode = 1;
  if (process.connected) {
    process.send?.({ kind: 'startupFailed', code, message }, () => {
      if (process.connected) process.disconnect?.();
    });
  } else {
    process.stderr.write(`${message}\n`);
  }
}

function hostModelAccess(real: boolean) {
  const asked: { renew?: () => void } = {};
  const holder = tokenHolder({ waitMs: 0, needed: () => asked.renew?.() });
  // #1875: The ChatGPT account session is kept in this host's memory only.
  const account = real && accountSignInOn(control) ? chatgptHost({ holder, store: memorySession() }) : undefined;
  asked.renew = () => { void account?.renew(); };
  const validate = (key: string) => validateKey(key, (token) => hostKeyProbe(token));
  const methods = account ? { chatgpt: account } : hostAccount(real);
  return { holder, signin: hostSignIn({ holder, validate, ...methods }) };
}

async function main() {
  assertControl();
  if (!process.send) throw new Error('The Punchlist host requires inherited bootstrap IPC.');
  const [home, soffice, mode] = process.argv.slice(2);
  const setupMode = mode === 'setup';
  const { OneDrive, OneDriveCommercial, OneDriveConsumer } = process.env;
  const install = resolveInstall({
    appData: home, env: { PUNCHLIST_HOME: home, OneDrive, OneDriveCommercial, OneDriveConsumer },
  });
  const local = {
    kind: 'hello', version: WIRE_VERSION, installId: await installIdentity(install), epoch: randomUUID(),
  } satisfies Hello;
  const real = realBuild();
  const { holder, signin } = hostModelAccess(real);
  const machine = real ? machineIdentity() : '';
  const peers = new Set<Duplex>();
  // #1739: Ownership can accept connections while the backend is still starting.
  const rejectPeer = (peer: Duplex) => { peer.destroy(); };
  let accept = rejectPeer;
  const { value: host, owner } = await startOwned(install, async () => {
    const { localPath, workPath, libreOfficeProfile } = install.places();
    const convert = libreOfficeConverter({ soffice, profile: libreOfficeProfile });
    return resultValue(await startHost({
      install,
      backendOptions: (sharedPath, person) => ({
        sharedPath, localPath, workPath, person,
        label: real ? os.hostname() : 'Test host',
        user: () => real ? os.userInfo().username : 'Test user',
        ...(machine ? { machine: () => machine } : {}),
        ...(real ? { inTouch: inTouchWith(sharedPath) } : {}),
        ...hostModelOptions(holder, convert),
        meaning: hostMeaning(localPath),
        convert,
      }),
      storeServices: hostServices,
      signin,
      ...(setupMode ? { allowNoFolder: true as const } : {}),
    }));
  }, (peer) => accept(peer));

  let closing: Promise<void> | undefined;
  const shutdown = () => closing ??= teardown();

  async function teardown() {
    signin.close();
    accept = rejectPeer;
    try {
      await host.close();
    } finally {
      // #1739: Shutdown must not signal caller loss to a request that the host is still draining.
      for (const peer of peers) peer.destroy();
      await owner.close();
    }
  }
  try {
    const setup = hostSetup({ place: host.place, signin });
    if (control.host.outsideAccess) accept = await publicPeerHandler(install, local, host, setup, peers);
    bindBootstrap(shutdown);
    if (process.connected) process.send(local, () => undefined);
  } catch (error) {
    // #1739: Release ownership before reporting the original setup failure.
    await shutdown().catch(() => undefined);
    throw error;
  }
}

void main().catch(reportFailure);
