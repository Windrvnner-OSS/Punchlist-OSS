import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { libreOfficeConverter } from '../backend/convert';
import { startupFailure } from './startupFailure';
import { validateKey } from '../backend/keyCheck';
import { tokenHolder } from '../backend/signInToken';
import { assertControl, control } from '../control';
import { failedWith, ok, resultValue, unavailable, type Result } from '../domain/result';
import { catalogJson, createCatalogPeer, type Request } from './catalogPeer';
import { fileSession, type SessionStore } from './chatgptSession';
import { takeTurn } from './oauth';
import { configuredAccount, hostAccount } from './hostAccount';
import { hostKeyProbe, hostModelOptions, realBuild } from './hostModel';
import { hostSetup } from './hostSetup';
import { hostSignIn } from './hostSignIn';
import { startHost, type RunningHost } from './lifecycle';
import { endModelWork } from './modelShutdown';
import { hostMeaning } from './meaningWorkerClient';
import { hostServices, type FolderRuntime } from './runtime';
import { inTouchWith, machineIdentity } from './platform';
import { resolveInstall, type Install } from './install';
import { useOwnTempFolder } from './ownTemp';
import { installIdentity, startOwned } from './ownership';
import { answerPublicHello, type PublicProofHost } from './publicHello';
import { publishPublicHostKey } from './publicHostKey';
import {
  MAX_FRAME_BYTES, MAX_HELLO_BYTES, readFrames, WIRE_VERSION, writeFrame, type Hello, type WireFrame,
} from './socketFrames';
import { hostStopPeer } from './stopPeer';

/** What a peer needs from the host to stop it or to let its replies finish. */
interface HostEnding {
  stop: ReturnType<typeof hostStopPeer>;
  replies: Set<Promise<void>>;
}

const requestFailed = (error: unknown) => failedWith('The Punchlist host request failed', error);

function reportFolderSwitch(result: Result<void>) {
  if (!result.ok) process.stderr.write(`${result.error.message}\n`);
}

async function publicPeer(
  socket: Duplex, local: PublicProofHost, host: RunningHost, setup: ReturnType<typeof hostSetup>, ending: HostEnding,
) {
  const peer = new AbortController();
  const detach = () => peer.abort();
  socket.once('close', detach);
  socket.once('end', detach);
  socket.on('error', detach);
  const catalog = createCatalogPeer(peer.signal);
  // #1739: With no runtime yet (a fresh install), only the setup commands answer.
  const settingUp = () => host.inSetup() || setup.busy();

  function receive(frame: Extract<WireFrame, { kind: 'request' }> & { method: Request['method'] }) {
    return host.withReply(async () => {
      const { id, method, payload, bytes } = frame;
      const pause = () => {
        void writeFrame(socket, { kind: 'waitingForSignIn', id }).catch(() => socket.destroy());
      };
      const dispatch = async (runtime: FolderRuntime) =>
        ok(await catalog(runtime, { method, payload, bytes }));
      const result = settingUp()
        ? await setup({ method, payload, bytes }, peer.signal).then(ok, requestFailed)
        : await host.accept(dispatch, peer.signal, pause)
          .catch(requestFailed);
      if (peer.signal.aborted) return false;
      await writeFrame(socket, { kind: 'response', id, payload: catalogJson(result.ok ? result.value : result) });
      return result.ok && result.value.ok;
    }).then(reportFolderSwitch);
  }

  /** A lifecycle peer may only stop the host; a stopping host answers nothing else. */
  function route(frame: Extract<WireFrame, { kind: 'request' }>, lifecycle: boolean) {
    const { stop, replies } = ending;
    if (frame.method === 'host.stop') {
      void stop.request(socket, frame).catch(() => socket.destroy());
    } else if (lifecycle || stop.socket()) {
      const payload = unavailable(lifecycle
        ? 'This connection can only stop the Punchlist host.' : 'The Punchlist host is stopping.');
      void writeFrame(socket, { kind: 'response', id: frame.id, payload }).catch(() => socket.destroy());
    } else {
      const reply = receive({ ...frame, method: frame.method }).catch(() => { socket.destroy(); });
      replies.add(reply);
      void reply.then(() => replies.delete(reply));
    }
  }

  try {
    const frames = readFrames(socket, MAX_HELLO_BYTES, MAX_FRAME_BYTES);
    const lifecycle = await answerPublicHello(socket, frames, local);
    for await (const frame of frames) {
      if (frame.kind !== 'request') break;
      // #1739: Continue reading so disconnect can retire the peer while an admitted request is waiting.
      route(frame, lifecycle);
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
  setup: ReturnType<typeof hostSetup>, peers: Set<Duplex>, ending: HostEnding,
) {
  const proof = { ...local, key: await publishPublicHostKey(install, local.installId) };
  return (peer: Duplex) => {
    peers.add(peer);
    peer.once('close', () => peers.delete(peer));
    void publicPeer(peer, proof, host, setup, ending);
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
  const { code, message } = startupFailure(error);
  process.exitCode = 1;
  if (process.connected) {
    process.send?.({ kind: 'startupFailed', code, message }, () => {
      if (process.connected) process.disconnect?.();
    });
  } else {
    process.stderr.write(`${message}\n`);
  }
}

function hostModelAccess(real: boolean, session: SessionStore) {
  const asked: { renew?: () => void } = {};
  const holder = tokenHolder({ waitMs: 0, needed: () => asked.renew?.() });
  const account = configuredAccount(real, control, holder, session);
  const renew = () => { void account?.renew(); };
  asked.renew = renew;
  const validate = (key: string) => validateKey(key, (token) => hostKeyProbe(token));
  const methods = account ? { account } : hostAccount(real);
  return { holder, signin: hostSignIn({ holder, validate, ...methods }), renewSaved: renew };
}

interface BackendStart {
  install: ReturnType<typeof resolveInstall>;
  soffice: string;
  setupMode: boolean;
  real: boolean;
  machine: string;
  holder: ReturnType<typeof hostModelAccess>['holder'];
  signin: ReturnType<typeof hostModelAccess>['signin'];
}

async function startBackend(o: BackendStart) {
  const { install, real, machine, holder } = o;
  const { localPath, workPath, libreOfficeProfile } = install.places();
  useOwnTempFolder(path.join(workPath, 'temp'));
  const convert = libreOfficeConverter({ soffice: o.soffice, profile: libreOfficeProfile });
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
    signin: o.signin,
    holder,
    ...(o.setupMode ? { allowNoFolder: true as const } : {}),
  }));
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
  // The ChatGPT sign-in is saved in this PC's own folder, outside the shared one (#1739).
  const session = fileSession(path.join(install.places().localPath, 'account-session.json'));
  const { holder, signin, renewSaved } = hostModelAccess(real, session);
  const machine = real ? machineIdentity() : '';
  const peers = new Set<Duplex>();
  const replies = new Set<Promise<void>>();
  // #1739: Ownership can accept connections while the backend is still starting.
  const rejectPeer = (peer: Duplex) => { peer.destroy(); };
  let accept = rejectPeer;
  const { value: host, owner } = await startOwned(install, async () => {
    return startBackend({ install, soffice, setupMode, real, machine, holder, signin });
  }, (peer) => accept(peer));
  // Only the host that owns this install renews, so two starting hosts never spend one rotating refresh token.
  renewSaved();

  let closing: Promise<void> | undefined;
  const shutdown = () => closing ??= teardown();
  const stop = hostStopPeer(shutdown, () => closing !== undefined);

  async function teardown() {
    if (!stop.socket()) accept = rejectPeer;
    // #2009: the stop fires before the wait for replies, so a request waiting on the model ends instead of holding it
    await endModelWork({
      signin,
      holder,
      // A renewal already sent finishes and saves its token before ownership passes to the next host.
      finishRenewal: () => takeTurn(session, async () => undefined),
      stopHost: () => host.stop(),
    });
    // A socket stop must finish replies too: a TeamFolder reply can commit its folder after sending success.
    if (stop.socket()) await Promise.all(replies);
    const drained = await host.close().then(ok, requestFailed);
    accept = rejectPeer;
    // #1739: Shutdown must not signal caller loss to a request that the host is still draining.
    for (const peer of peers) {
      if (peer !== stop.socket()) peer.destroy();
    }
    await owner.close(() => stop.finish(drained)).catch((error) => {
      stop.socket()?.destroy();
      throw error;
    });
    resultValue(drained);
  }
  try {
    const setup = hostSetup({ place: host.place, signin });
    if (control.host.outsideAccess) accept = await publicPeerHandler(install, local, host, setup, peers, { stop, replies });
    bindBootstrap(shutdown);
    if (process.connected) process.send(local, () => undefined);
  } catch (error) {
    // #1739: Release ownership before reporting the original setup failure.
    await shutdown().catch(() => undefined);
    throw error;
  }
}

void main().catch(reportFailure);
