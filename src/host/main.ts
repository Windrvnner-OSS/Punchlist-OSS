import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { z } from 'zod';
import { libreOfficeConverter } from '../backend/convert';
import { StandInService } from '../backend/service';
import { assertControl, control } from '../control';
import { errorText, failedWith, ok, resultValue, unavailable } from '../domain/result';
import { startHost, type RunningHost } from './lifecycle';
import { hostServices, type FolderRuntime } from './runtime';
import { createPrivateViewPeer } from './privateView';
import { resolveInstall } from './install';
import { installIdentity, startOwned } from './ownership';
import { handshake, readFrames, validateHello, WIRE_VERSION, writeFrame, type Hello } from './socketFrames';

const privateRequest = z.strictObject({
  kind: z.literal('request'),
  id: z.string().min(1),
  method: z.enum(['describe', 'call', 'on']),
  payload: z.unknown(),
});

const call = z.strictObject({ service: z.string(), method: z.string(), args: z.array(z.unknown()) });

const unsupportedService = 'This transport does not offer the requested service.';

async function publicPeer(peer: Duplex, local: Hello) {
  try {
    const frames = readFrames(peer);
    await handshake(peer, frames, local);
    for await (const frame of frames) {
      if (frame.kind !== 'request') break;
      // #1739: Request data carries no authority on the public endpoint.
      await writeFrame(peer, { kind: 'response', id: frame.id, payload: unavailable(unsupportedService) });
    }
  } catch {
    // #1739: Malformed frames and disconnected peers end only this connection.
  } finally {
    peer.destroy();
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

function privatePeer(local: Hello, host: RunningHost, shutdown: () => Promise<void>) {
  const peer = new AbortController();
  const detach = () => {
    if (peer.signal.aborted) return;
    peer.abort();
    process.off('message', receive);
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
    const reply = host.accept(async (runtime) => ok(await privateReply(runtime, request.data)), peer.signal)
      .catch((error) => failedWith('The test host request failed', error));
    void reply.then((result) => {
      const payload = result.ok ? result.value : result;
      if (!peer.signal.aborted && process.connected) process.send?.({ kind: 'response', id, payload }, (error) => {
        if (error) disconnect();
      });
    }).catch(disconnect);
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
  const [home, soffice] = process.argv.slice(2);
  const install = resolveInstall({ appData: home, env: { PUNCHLIST_HOME: home } });
  const local: Hello = {
    kind: 'hello', version: WIRE_VERSION, installId: await installIdentity(install), epoch: randomUUID(),
  };
  const peers = new Set<Duplex>();
  // #1739: Ownership can accept connections while the backend is still starting.
  const rejectPeer = (peer: Duplex) => { peer.destroy(); };
  let accept = rejectPeer;
  const { value: host, owner } = await startOwned(install, async () => {
    const { localPath, workPath, libreOfficeProfile } = install.places();
    return resultValue(await startHost({
      install,
      backendOptions: (sharedPath, person) => ({
        sharedPath, localPath, workPath, person, label: 'Test host', user: () => 'Test user',
        service: new StandInService(() => '', ''),
        convert: libreOfficeConverter({ soffice, profile: libreOfficeProfile }),
      }),
      storeServices: hostServices,
    }));
  }, (peer) => accept(peer));

  let closing: Promise<void> | undefined;
  const shutdown = () => closing ??= teardown();

  async function teardown() {
    accept = rejectPeer;
    for (const peer of peers) peer.destroy();
    try {
      await host.close();
    } finally {
      await owner.close();
    }
  }
  try {
    if (control.desktop.outsideAccess) accept = (peer) => {
      peers.add(peer);
      peer.once('close', () => peers.delete(peer));
      void publicPeer(peer, local);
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
