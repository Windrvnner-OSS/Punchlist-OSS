import { callLog } from '../backend/callLog';
import { openNodeFolder } from '../backend/nodeFolder';
import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { libreOfficeConverter } from '../backend/convert';
import { startupFailure } from './startupFailure';
import { validateKey } from '../backend/keyCheck';
import { tokenHolder } from '../backend/signInToken';
import { assertControl, control } from '../control';
import { errorText, ok, resultValue, unavailable } from '../domain/result';
import { catalogJson, createCatalogPeer, type Request } from './catalogPeer';
import { fileSession, type SessionStore } from './chatgptSession';
import { takeTurn } from './oauth';
import { hostTeardown } from './hostTeardown';
import { markedStart, releaseAfterFailure } from './hostFailureRelease';
import { clearStarting, hostEventLog, reportFolderSwitch, type HostEventLog } from './hostLog';
import { hostLifecycle } from './processLifecycle';
import { configuredAccount, hostAccount } from './hostAccount';
import { hostKeyProbe, hostModelOptions, hostService, realBuild } from './hostModel';
import { hostSetup } from './hostSetup';
import { hostSignIn } from './hostSignIn';
import { startHost, type RunningHost } from './lifecycle';
import { hostMeaning } from './meaningWorkerClient';
import { hostServices, type FolderRuntime } from './runtime';
import { inTouchWith, machineIdentity } from './platform';
import { resolveInstall, type Install } from './install';
import { useOwnTempFolder } from './ownTemp';
import { installIdentity, startOwned } from './ownership';
import { endPeer } from './peerGone';
import { requestFailed } from './requestFailed';
import { hostBuildId } from './buildId';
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
  /** True from the moment any shutdown starts (a stop request, a signal or a fatal error). */
  closing: () => boolean;
  log: HostEventLog;
}

type CatalogFrame = Extract<WireFrame, { kind: 'request' }> & { method: Request['method'] };

function catalogReceiver(
  socket: Duplex, host: RunningHost, setup: ReturnType<typeof hostSetup>, log: HostEventLog, peer: AbortController,
) {
  const catalog = createCatalogPeer(peer.signal);
  // #1739: While the host is in setup, only the setup commands answer.
  const settingUp = () => host.inSetup() || setup.busy();

  return async ({ id, method, payload, bytes }: CatalogFrame) => {
    const pause = () => {
      void writeFrame(socket, { kind: 'waitingForSignIn', id })
        .catch((error) => endPeer(socket, error, 'telling a peer the host waits for sign-in'));
    };
    const dispatch = async (runtime: FolderRuntime) =>
      ok(await catalog(runtime, { method, payload, bytes }));
    const reply = await host.withReply(async () => (
      settingUp()
        ? await setup({ method, payload, bytes }, peer.signal).then(ok, requestFailed)
        : await host.accept(dispatch, peer.signal, pause).catch(requestFailed)
    ), peer.signal);
    reportFolderSwitch(log, reply);
    if (peer.signal.aborted) return;
    const { result, switchResult } = reply;
    const dispatchResult = result.ok ? result.value : result;
    const response = switchResult && !switchResult.ok ? switchResult : dispatchResult;
    await writeFrame(socket, { kind: 'response', id, payload: catalogJson(response) });
  };
}

async function publicPeer(
  socket: Duplex, local: PublicProofHost, host: RunningHost, setup: ReturnType<typeof hostSetup>, ending: HostEnding,
) {
  const peer = new AbortController();
  const detach = () => peer.abort();
  socket.once('close', detach);
  socket.once('end', detach);
  socket.on('error', detach);
  const receive = catalogReceiver(socket, host, setup, ending.log, peer);

  /** A lifecycle peer may only stop the host; a stopping host answers nothing else. */
  function route(frame: Extract<WireFrame, { kind: 'request' }>, lifecycle: boolean) {
    const { stop, replies, closing } = ending;
    if (frame.method === 'host.stop') {
      void stop.request(socket, frame).catch((error) => endPeer(socket, error, 'answering a stop request'));
    } else if (lifecycle || closing()) {
      const payload = unavailable(lifecycle
        ? 'This connection can only stop the Punchlist host.' : 'The Punchlist host is stopping.');
      void writeFrame(socket, { kind: 'response', id: frame.id, payload })
        .catch((error) => endPeer(socket, error, 'refusing a request while the host stops'));
    } else {
      const reply = receive({ ...frame, method: frame.method })
        .catch((error) => endPeer(socket, error, 'answering a request'));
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
  } catch (error) {
    // #1739: Malformed frames and disconnected peers end only this connection.
    endPeer(socket, error, 'reading a peer\'s frames');
  } finally {
    detach();
    socket.destroy();
  }
}

async function publicPeerHandler(
  install: Install, local: Pick<PublicProofHost, 'installId' | 'epoch'>, host: RunningHost,
  setup: ReturnType<typeof hostSetup>, peers: Set<Duplex>, ending: HostEnding,
) {
  // #1958: The host names the build it runs, so a client from another build can replace it.
  const build = hostBuildId(process.argv[1] ?? '');
  const proof = { ...local, build, key: await publishPublicHostKey(install, local.installId) };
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
    void shutdown();
  };
  process.on('message', receive);
  process.once('disconnect', detach);
}

function reportFailure(error: unknown) {
  const { code, message } = startupFailure(error);
  process.exitCode = 1;
  process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), event: 'startupFailed', code, message })}\n`);
  if (process.connected) {
    process.send?.({ kind: 'startupFailed', code, message }, () => {
      if (process.connected) process.disconnect?.();
    });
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
  machine: ReturnType<typeof machineIdentity>;
  holder: ReturnType<typeof hostModelAccess>['holder'];
  signin: ReturnType<typeof hostModelAccess>['signin'];
}

async function startBackend(o: BackendStart) {
  const { install, real, machine, holder } = o;
  const { localPath, workPath, libreOfficeProfile } = install.places();
  const calls = callLog(openNodeFolder(localPath));
  useOwnTempFolder(path.join(workPath, 'temp'));
  return resultValue(await startHost({
    install,
    ownsInstall: true, // startOwned acquired the exclusive endpoint before calling startBackend.
    backendOptions: (sharedPath, person) => {
      const convert = libreOfficeConverter({ soffice: o.soffice, profile: libreOfficeProfile, sharedPath });
      return {
        sharedPath, localPath, workPath, person,
        label: real ? os.hostname() : 'Test host',
        user: () => real ? os.userInfo().username : 'Test user',
        ...(real ? { machineId: machine.id } : {}),
        ...(machine.owner ? { machine: () => machine.owner } : {}),
        ...(real ? { inTouch: inTouchWith(sharedPath) } : {}),
        ...hostModelOptions(holder, convert, hostService(holder, convert, real, calls)),
        meaning: hostMeaning(localPath, control.search, undefined, undefined, sharedPath),
        convert,
      };
    },
    storeServices: hostServices,
    signin: o.signin,
    holder,
    ...(o.setupMode ? { allowNoFolder: true as const } : {}),
  }));
}

/** The signals that end the host the way `stop host` does; SIGBREAK is a console's Ctrl-Break on Windows. */
const HOST_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])];

/** The first line of the host's log file: its pid, so a later launch can tell a live file from a dead one. */
const recordStart = () => process.stderr.write(
  `${JSON.stringify({ at: new Date().toISOString(), event: 'start', pid: process.pid })}\n`,
);

/** The host's one owner of its signals, drain and exit (`processLifecycle.ts`), logging to its own log file. */
function ownLifecycle() {
  const log = hostEventLog({ stderr: (text) => process.stderr.write(text), now: () => new Date().toISOString() });
  const lifecycle = hostLifecycle({
    process: { on: (event, listener) => process.on(event, listener as never), exit: (code) => process.exit(code) },
    log,
    // A token renewal already sent waits up to modelWait for the service, so the drain gets that and some more.
    stopMs: control.timings.modelWait + control.timings.hostStopGrace,
    signals: HOST_SIGNALS,
  });
  return { log, lifecycle };
}

function sendHello(local: Hello, log: HostEventLog) {
  if (!process.connected) return;
  process.send?.(local, (error) => {
    if (error) log.event('helloNotSent', { cause: errorText(error) });
  });
}

/** The install the launcher named in the host's arguments. */
function launchedInstall() {
  const [home, soffice, mode] = process.argv.slice(2);
  const { OneDrive, OneDriveCommercial, OneDriveConsumer } = process.env;
  const env = { PUNCHLIST_HOME: home, OneDrive, OneDriveCommercial, OneDriveConsumer };
  return { install: resolveInstall({ appData: home, env }), soffice, setupMode: mode === 'setup' };
}

async function main() {
  recordStart();
  assertControl();
  if (!process.send) throw new Error('The Punchlist host requires inherited bootstrap IPC.');
  const { install, soffice, setupMode } = launchedInstall();
  const { log, lifecycle } = ownLifecycle();
  lifecycle.begin();
  const local = {
    kind: 'hello', version: WIRE_VERSION, installId: await installIdentity(install), epoch: randomUUID(),
  } satisfies Hello;
  const real = realBuild();
  // The ChatGPT sign-in is saved in this PC's own folder, outside the shared one (#1739).
  const session = fileSession(path.join(install.places().localPath, 'account-session.json'));
  const { holder, signin, renewSaved } = hostModelAccess(real, session);
  // Saved-effect ownership identifies the installation, regardless of which model service the host uses.
  const machine = machineIdentity();
  const peers = new Set<Duplex>();
  const replies = new Set<Promise<void>>();
  // #1739: Ownership can accept connections while the backend is still starting.
  const rejectPeer = (peer: Duplex) => { peer.destroy(); };
  let accept = rejectPeer;
  lifecycle.step('starting the backend');
  const localFolder = install.places().localPath;
  const { value: host, owner } = await startOwned(install, async () => {
    const start = () => startBackend({ install, soffice, setupMode, real, machine, holder, signin });
    return markedStart({ localFolder, start, log, lifecycle });
  }, (peer) => accept(peer));
  // Only the host that owns this install renews, so two starting hosts never spend one rotating refresh token.
  renewSaved();

  const stop = hostStopPeer(lifecycle.shutdown, lifecycle.stopping);
  const teardown = hostTeardown({
    host, owner, peers, replies,
    stopSocket: stop.socket,
    holds: stop.holds,
    destroyHeld: stop.destroyHeld,
    finishStop: stop.finish,
    refuseNewPeers: () => { accept = rejectPeer; },
    // A renewal already sent finishes and saves its token before ownership passes to the next host.
    modelWork: {
      signin, holder, finishRenewal: () => takeTurn(session, async () => undefined), stopHost: () => host.stop(),
    },
    failed: requestFailed,
  });
  lifecycle.attach(teardown);
  try {
    lifecycle.step('opening the host to peers');
    const setup = hostSetup({ place: host.place, signin });
    const ending = { stop, replies, closing: lifecycle.stopping, log };
    if (control.host.outsideAccess) accept = await publicPeerHandler(install, local, host, setup, peers, ending);
    bindBootstrap(() => lifecycle.shutdown(0));
    // Ready whether or not the launcher is still there to hear the hello: a detached host may outlive it.
    lifecycle.ready();
    clearStarting(localFolder, process.pid);
    sendHello(local, log);
  } catch (error) {
    await releaseAfterFailure({ localFolder, lifecycle, log, error });
    throw error;
  }
}

void main().catch(reportFailure);
