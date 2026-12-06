import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Duplex } from 'node:stream';
import { z } from 'zod';
import { libreOfficeConverter } from '../backend/convert';
import { validateKey } from '../backend/keyCheck';
import { tokenHolder } from '../backend/signInToken';
import { memorySession } from '../desktop/chatgptSession';
import { assertControl, control } from '../control';
import { errorText, failedWith, ok, resultValue, unavailable, type Result } from '../domain/result';
import { catalogJson, createCatalogPeer } from './catalogPeer';
import { accountSignInOn, chatgptHost } from './chatgptHostSignIn';
import { hostIdentity, hostKeyProbe } from './hostModel';
import { hostSetup } from './hostSetup';
import { hostBackendOptions } from './hostBackendOptions';
import { hostSignIn } from './hostSignIn';
import { startHost, type RunningHost } from './lifecycle';
import { hostServices, type FolderRuntime } from './runtime';
import { createPrivateViewPeer } from './privateView';
import { resolveInstall } from './install';
import { installIdentity, startOwned } from './ownership';
import {
  handshake, isCatalogMethod, readFrames, requestMethods, validateHello, WIRE_VERSION, writeFrame,
  type Hello, type WireFrame,
} from './socketFrames';

/** The meaning models travel beside the built program, as its worker does (scripts/cli-build.mjs). */
const modelsBesideProgram = () => resolve(dirname(fileURLToPath(import.meta.url)), 'meaning-models');

const privateRequest = z.strictObject({
  kind: z.literal('request'),
  id: z.string().min(1),
  method: z.enum(requestMethods),
  payload: z.unknown(),
});

const call = z.strictObject({ service: z.string(), method: z.string(), args: z.array(z.unknown()) });

const unsupportedService = 'This transport does not offer the requested service.';

const requestFailed = (error: unknown) => failedWith('The test host request failed', error);

function reportFolderSwitch(result: Result<void>) {
  if (!result.ok) process.stderr.write(`${result.error.message}\n`);
}

async function publicPeer(socket: Duplex, local: Hello, host: RunningHost, setup: ReturnType<typeof hostSetup>) {
  const peer = new AbortController();
  const detach = () => peer.abort();
  socket.once('close', detach);
  socket.once('end', detach);
  socket.on('error', detach);
  const catalog = createCatalogPeer('outside', peer.signal);
  // #1739: With no runtime yet (a fresh install), only the setup commands answer.
  const settingUp = () => host.inSetup() || setup.busy();

  function receive(frame: Extract<WireFrame, { kind: 'request' }>) {
    return host.withReply(async () => {
      const { id, method, payload, bytes } = frame;
      const result = isCatalogMethod(method) && settingUp()
        ? await setup({ method, payload, bytes }).then(ok, requestFailed)
        : isCatalogMethod(method)
        ? await host.accept(async (runtime) => ok(await catalog(runtime, { method, payload, bytes })), peer.signal)
          .catch(requestFailed)
        : ok(unavailable(unsupportedService));
      if (peer.signal.aborted) return false;
      await writeFrame(socket, { kind: 'response', id, payload: catalogJson(result.ok ? result.value : result) });
      return result.ok && result.value.ok;
    }).then(reportFolderSwitch);
  }

  try {
    const frames = readFrames(socket);
    await handshake(socket, frames, local);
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

async function privateReply(
  { bridge }: FolderRuntime,
  { method, payload }: z.infer<typeof privateRequest>,
): Promise<unknown> {
  if (method === 'describe' && payload === null) return ok(bridge.describe());
  if (method === 'call') {
    const args = call.safeParse(payload);
    if (args.success) return bridge.call(args.data.service, args.data.method, args.data.args);
  }
  return unavailable(unsupportedService);
}

function detachOnPrivateIpcError(detach: () => void) {
  // #1739: An inherited IPC error retires the private peer just like a disconnect.
  process.on('error', detach);
}

function bindIpcView(host: RunningHost, signal: AbortSignal, disconnect: () => void) {
  const view = createPrivateViewPeer({
    active: host.active,
    signal,
    disconnect,
    send: (frame) => new Promise<void>((resolve, reject) => {
      if (!process.send || !process.connected) {
        reject(new Error('Private host IPC is disconnected.'));
        return;
      }
      process.send(frame, (error: Error | null) => {
        if (error) reject(error);
        else resolve();
      });
    }),
  });
  const stopRuntime = host.onRuntime(view.runtimeChanged);
  signal.addEventListener('abort', stopRuntime, { once: true });
  return view;
}

async function sendPrivateReply(result: Result<unknown>, id: string, catalog: boolean, signal: AbortSignal) {
  if (signal.aborted || !process.connected || !process.send) return false;
  const value = result.ok ? result.value : result;
  const payload = catalog ? catalogJson(value) : value;
  await new Promise<void>((resolve, reject) => {
    process.send!({ kind: 'response', id, payload }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  return result.ok && !!value && typeof value === 'object' && 'ok' in value && value.ok === true;
}

function privatePeer(local: Hello, host: RunningHost, shutdown: () => Promise<void>) {
  const peer = new AbortController();
  const detach = () => {
    if (peer.signal.aborted) return;
    peer.abort();
    process.off('message', receive);
  };
  const catalog = createCatalogPeer('desktop', peer.signal);
  const respond = (runtime: FolderRuntime, request: z.infer<typeof privateRequest>) => {
    const { method, payload } = request;
    return isCatalogMethod(method)
      ? catalog(runtime, { method, payload })
      : privateReply(runtime, request);
  };
  let validated = false;
  const disconnect = () => {
    detach();
    if (process.connected) process.disconnect?.();
  };
  const receive = (message: unknown) => {
    if (message === 'shutdown') {
      disconnect();
      void shutdown().catch(reportFailure);
      return;
    }
    if (!validated) {
      try {
        validateHello(message, local);
        validated = true;
      } catch {
        disconnect();
      }
      return;
    }
    const request = privateRequest.safeParse(message);
    if (!request.success) {
      disconnect();
      return;
    }
    const { id, method, payload } = request.data;
    if (method === 'on') {
      view.request(id, payload);
      return;
    }
    void host.withReply(async () => {
      const reply = host.accept(async (runtime) => ok(await respond(runtime, request.data)), peer.signal)
        .catch(requestFailed);
      return sendPrivateReply(await reply, id, isCatalogMethod(method), peer.signal);
    }).then(reportFolderSwitch).catch(disconnect);
  };
  const view = bindIpcView(host, peer.signal, disconnect);
  process.on('message', receive);
  detachOnPrivateIpcError(detach);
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

async function main() {
  assertControl();
  if (!process.send) throw new Error('The test host requires inherited bootstrap IPC.');
  const [home, soffice, mode] = process.argv.slice(2);
  const setupMode = mode === 'setup';
  const { OneDrive, OneDriveCommercial, OneDriveConsumer } = process.env;
  const install = resolveInstall({
    appData: home, env: { PUNCHLIST_HOME: home, OneDrive, OneDriveCommercial, OneDriveConsumer },
  });
  const local: Hello = {
    kind: 'hello', version: WIRE_VERSION, installId: await installIdentity(install), epoch: randomUUID(),
  };
  const asked: { renew?: () => void } = {};
  const holder = tokenHolder({ waitMs: 0, needed: () => asked.renew?.() });
  // #1739: with the ChatGPT account service the host signs in with the account, kept in memory only.
  const account = accountSignInOn(control) ? chatgptHost({ holder, store: memorySession() }) : undefined;
  asked.renew = () => { void account?.renew(); };
  const validate = (key: string) => validateKey(key, (token) => hostKeyProbe(token));
  const signin = hostSignIn({ holder, validate, ...(account ? { chatgpt: account } : {}) });
  const peers = new Set<Duplex>();
  // #1739: Ownership can accept connections while the backend is still starting.
  const rejectPeer = (peer: Duplex) => { peer.destroy(); };
  let accept = rejectPeer;
  const { value: host, owner } = await startOwned(install, async () => {
    const { localPath, workPath, libreOfficeProfile } = install.places();
    const convert = libreOfficeConverter({ soffice, profile: libreOfficeProfile });
    return resultValue(await startHost({
      install,
      backendOptions: (sharedPath, person) => hostBackendOptions({
        sharedPath, person, places: { localPath, workPath }, holder, convert,
        ...hostIdentity(), meaning: { modelPath: modelsBesideProgram() },
      }),
      storeServices: hostServices,
      signin,
      ...(setupMode ? { allowNoFolder: true as const } : {}),
    }));
  }, (peer) => accept(peer));

  let closing: Promise<void> | undefined;
  const shutdown = () => closing ??= teardown();

  async function teardown() {
    accept = rejectPeer;
    account?.close();
    for (const peer of peers) peer.destroy();
    try {
      await host.close();
    } finally {
      await owner.close();
    }
  }
  try {
    const setup = hostSetup({ place: host.place, signin });
    if (control.desktop.outsideAccess) accept = (peer) => {
      peers.add(peer);
      peer.once('close', () => peers.delete(peer));
      void publicPeer(peer, local, host, setup);
    };
    privatePeer(local, host, shutdown);
    if (process.connected) process.send(local, () => undefined);
  } catch (error) {
    // #1739: Release ownership before reporting the original setup failure.
    await shutdown().catch(() => undefined);
    throw error;
  }
}

void main().catch(reportFailure);
