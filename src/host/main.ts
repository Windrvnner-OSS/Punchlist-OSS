import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { z } from 'zod';
import { composeBackend } from '../backend/compose';
import { libreOfficeConverter } from '../backend/convert';
import { StandInService } from '../backend/service';
import { assertControl, control } from '../control';
import { errorText, ok, unavailable } from '../domain/result';
import { serve } from '../desktop/host';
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
  bridge: ReturnType<typeof serve>,
  { method, payload }: z.infer<typeof privateRequest>,
): Promise<unknown> {
  if (method === 'describe' && payload === null) return ok(bridge.describe());
  if (method === 'call') {
    const args = call.safeParse(payload);
    if (args.success) return bridge.call(args.data.service, args.data.method, args.data.args);
  }
  return unavailable(unsupportedService);
}

function privatePeer(local: Hello, bridge: ReturnType<typeof serve>, shutdown: () => Promise<void>) {
  let validated = false;
  const disconnect = () => {
    process.off('message', receive);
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
    const { id } = request.data;
    const reply = privateReply(bridge, request.data);
    void reply.then((payload) => {
      if (process.connected) process.send?.({ kind: 'response', id, payload }, (error) => {
        if (error) disconnect();
      });
    });
  };
  process.on('message', receive);
  process.once('disconnect', () => process.off('message', receive));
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
  const [home, sharedPath, localPath, workPath, profile, soffice] = process.argv.slice(2);
  const install = resolveInstall({ appData: home, env: { PUNCHLIST_HOME: home } });
  const local: Hello = {
    kind: 'hello', version: WIRE_VERSION, installId: await installIdentity(install), epoch: randomUUID(),
  };
  const peers = new Set<Duplex>();
  // #1739: Ownership can accept connections while the backend is still starting.
  const rejectPeer = (peer: Duplex) => { peer.destroy(); };
  let accept = rejectPeer;
  const { value: backend, owner } = await startOwned(install, async () => {
    return composeBackend({
      sharedPath, localPath, workPath, label: 'Test host', user: () => 'Test user',
      service: new StandInService(() => '', ''),
      convert: libreOfficeConverter({ soffice, profile }),
    });
  }, (peer) => accept(peer));

  const shutdown = async () => {
    accept = rejectPeer;
    for (const peer of peers) peer.destroy();
    try {
      await backend.close();
    } finally {
      await owner.close();
    }
  };
  try {
    const bridge = serve({
      repo: backend.repo, ai: backend.ai, docs: backend.docs, sheets: backend.sheets,
      qaLogs: backend.qaLogs, session: backend.session, conversations: backend.conversations,
    });
    if (control.desktop.outsideAccess) accept = (peer) => {
      peers.add(peer);
      peer.once('close', () => peers.delete(peer));
      void publicPeer(peer, local);
    };
    privatePeer(local, bridge, shutdown);
    if (process.connected) process.send(local, () => undefined);
  } catch (error) {
    // #1739: Release ownership before reporting the original setup failure.
    await shutdown().catch(() => undefined);
    throw error;
  }
}

void main().catch(reportFailure);
