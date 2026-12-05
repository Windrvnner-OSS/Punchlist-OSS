import childProcess, { type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { opendir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { control } from '../control';
import { fail, failedWith, invalid, ok, unavailable, type Result } from '../domain/result';
import type { ConfirmationAnswer } from '../app/actionConfirmation';
import type { CatalogDescription } from '../app/catalog';
import type { CatalogRequest, ActionOutcome } from '../app/dispatchCatalog';
import type { Available, BridgeApi } from '../shell/bridge';
import type { FileGrant, FileStageReply } from './fileGrants';
import type { Install } from './install';
import { connectLocal } from './localSocket';
import { installIdentity, ownershipEndpoint } from './ownership';
import { receivePublicHello } from './publicHello';
import { readPublicHostKey } from './publicHostKey';
import {
  FILE_CHUNK_BYTES, MAX_HELLO_BYTES, readFrames, validateHello, wirePayload, WIRE_VERSION, writeFrame,
  type Hello, type WireFrame,
} from './socketFrames';

type Client = 'desktop' | 'outside';
type Request = Omit<Extract<WireFrame, { kind: 'request' }>, 'payload'> & { payload: unknown };

type StageFile = (file: { name: string; bytes: Uint8Array }) => Promise<Result<{ fileGrant: FileGrant }>>;

export interface HostConnection {
  installId: string;
  epoch: string;
  describe(): Promise<Result<Available>>;
  call: BridgeApi['call'];
  catalog: {
    describe(): Promise<Result<CatalogDescription[]>>;
    stageFile: StageFile;
    dispatch(request: CatalogRequest): Promise<Result<ActionOutcome>>;
    confirm(receipt: string, answer: ConfirmationAnswer): Promise<Result<ActionOutcome>>;
  };
  close(): Promise<void>;
}

type Channel = {
  binary?: true;
  send(request: Request): Promise<void>;
  receive(response: (message: unknown) => void, lost: () => void): void;
  close(): void;
};

const unreachable = () => fail({ kind: 'unreachable', message: 'The test host connection closed.' });
const busy = () => fail({ kind: 'rejected', reason: 'busy', message: 'The host endpoint is occupied.' });

type SendRequest = (method: Request['method'], payload: unknown, bytes?: Uint8Array) => Promise<unknown>;

type StageReply = Result<FileStageReply>;
type Granted = Result<{ fileGrant: string }>;

/** Checks one chunk's reply: the grant on the last chunk, otherwise the running byte count. */
function chunkReply(reply: StageReply, last: boolean, end: number): Granted | undefined {
  if (!reply.ok) return reply;
  const value = reply.value;
  if (last) return 'fileGrant' in value ? ok(value) : fail(invalid('Unexpected file staging reply'));
  return 'received' in value && value.received === end ? undefined : fail(invalid('Unexpected file staging reply'));
}

/** The file's chunks in order; a file that fits one chunk is sent whole, as one frame without `last`. */
function* fileChunks(bytes: Uint8Array | undefined) {
  const length = bytes?.byteLength ?? 0;
  const chunked = length > FILE_CHUNK_BYTES;
  for (let offset = 0; ; offset += FILE_CHUNK_BYTES) {
    const end = Math.min(offset + FILE_CHUNK_BYTES, length);
    yield { chunk: chunked ? bytes?.subarray(offset, end) : bytes, last: end === length, offset, end, chunked };
    if (end === length) return;
  }
}

function fileStager(request: SendRequest, binary?: true): StageFile {
  async function stage({ name, bytes }: Parameters<StageFile>[0]): ReturnType<StageFile> {
    try {
      for (const { chunk, last, offset, end, chunked } of fileChunks(binary ? bytes : undefined)) {
        const payload = chunked ? { name, offset, last } : { name };
        const reply = await request('catalog.stageFile', payload, chunk);
        const settled = chunkReply(reply as StageReply, last, end);
        if (settled) return settled;
      }
      return fail(invalid('Unexpected file staging reply'));
    } catch (error) {
      return failedWith('Could not stage the file', error);
    }
  }

  // One connection has one open staging buffer, so whole-file calls cannot interleave.
  let previous = Promise.resolve();
  return (file) => {
    const result = previous.then(() => stage(file));
    previous = result.then(() => undefined);
    return result;
  };
}

function bridge(remote: Pick<Hello, 'installId' | 'epoch'>, channel: Channel): HostConnection {
  let closed = false;
  const pending = new Map<string, (response: unknown) => void>();
  const close = () => {
    if (closed) return;
    closed = true;
    for (const settle of pending.values()) settle(unreachable());
    pending.clear();
    channel.close();
  };
  channel.receive((message) => {
    const response = message as Partial<Extract<WireFrame, { kind: 'response' }>> | null;
    if (response?.kind !== 'response' || typeof response.id !== 'string') return;
    pending.get(response.id)?.(response.payload);
    pending.delete(response.id);
  }, close);
  const request: SendRequest = (method, payload, bytes) => {
    if (closed) return Promise.resolve(unreachable());
    if (method.startsWith('catalog.') && !wirePayload.safeParse(payload).success) {
      return Promise.resolve(fail(invalid('Invalid catalog payload')));
    }
    const id = randomUUID();
    return new Promise((resolve) => {
      pending.set(id, resolve);
      const frame = { kind: 'request' as const, id, method, payload, ...(bytes === undefined ? {} : { bytes }) };
      void channel.send(frame).catch(close);
    });
  };
  return {
    installId: remote.installId,
    epoch: remote.epoch!,
    describe: () => request('describe', null) as Promise<Result<Available>>,
    call: (service, method, args) => request('call', { service, method, args }),
    catalog: {
      describe: () => request('catalog.describe', null) as Promise<Result<CatalogDescription[]>>,
      stageFile: fileStager(request, channel.binary),
      dispatch: (input) => request('catalog.dispatch', input) as Promise<Result<ActionOutcome>>,
      confirm: (receipt, answer) => request('catalog.confirm', { receipt, answer }) as Promise<Result<ActionOutcome>>,
    },
    close: async () => close(),
  };
}

async function probe(
  endpoint: string, install: Install, installId: string, client: Client,
): Promise<Result<HostConnection> | null> {
  let peer: Awaited<ReturnType<typeof connectLocal>>;
  try {
    peer = await connectLocal(endpoint);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ECONNREFUSED') return null;
    return unavailable('The host endpoint could not be accessed.');
  }

  const frames = readFrames(peer, MAX_HELLO_BYTES);
  try {
    const remote = await receivePublicHello(peer, frames, installId,
      (signal) => readPublicHostKey(install, installId, signal));
    // #1739: An existing public endpoint cannot grant desktop authority.
    if (client === 'desktop') {
      peer.destroy();
      return unavailable('The desktop test bridge requires inherited IPC.');
    }
    return ok(bridge(remote, {
      binary: true,
      // #1739: The public endpoint refuses these methods without needing any private arguments.
      send: async (request) => writeFrame(peer, {
        ...request, payload: request.method.startsWith('catalog.') ? wirePayload.parse(request.payload) : null,
      }),
      receive(response, lost) {
        void (async () => {
          for await (const frame of frames) response(frame);
        })().then(lost, lost);
      },
      close: () => { peer.destroy(); },
    }));
  } catch (error) {
    peer.destroy();
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EOF' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'ETIMEDOUT') return busy();
    return unavailable('The host did not provide a compatible hello.');
  }
}

/**
 * The host's arguments. An outside client may start a host with no saved folder, which then serves only sign-in and
 * the folder (#1739); a saved folder that cannot be opened still refuses to start.
 */
export async function launchArgs(install: Install, client: Client): Promise<string[] | null> {
  try {
    const { sharedPath } = install.places();
    if (sharedPath) await (await opendir(sharedPath)).close();
    const soffice = install.soffice();
    if (!soffice || (!sharedPath && client !== 'outside')) return null;
    const args = [path.resolve(install.home), path.resolve(soffice)];
    return sharedPath ? args : [...args, 'setup'];
  } catch {
    return null;
  }
}

function send(child: ChildProcess, message: Request | Hello): Promise<void> {
  return new Promise((resolve, reject) => {
    child.send(message, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function bootstrap(child: ChildProcess): Promise<unknown> {
  // #1739: Keep late child IPC errors handled after bootstrap or the private bridge settles.
  child.on('error', () => undefined);
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      child.off('message', receive);
      child.off('disconnect', lost);
      child.off('error', error);
    };
    const receive = (message: unknown) => {
      const kind = (message as { kind?: unknown } | null)?.kind;
      if (kind !== 'hello' && kind !== 'startupFailed') return;
      cleanup();
      resolve(message);
    };
    const error = (cause: Error) => {
      cleanup();
      reject(cause);
    };
    const lost = () => error(new Error('Host disconnected during startup'));
    child.on('message', receive);
    child.once('disconnect', lost);
    child.once('error', error);
  });
}

function privateBridge(child: ChildProcess, remote: Hello) {
  return bridge(remote, {
    send: (request) => send(child, request),
    receive(response, lost) {
      child.on('message', response);
      child.once('disconnect', lost);
      child.once('error', lost);
    },
    close() {
      if (child.connected) child.disconnect();
    },
  });
}

async function stopIncompatibleChild(child: ChildProcess): Promise<void> {
  // #1739: Only the incompatible child we launched is stopped. Ownership remains with the host process.
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

async function launch(
  args: string[], endpoint: string, install: Install, local: Hello, client: Client,
): Promise<Result<HostConnection>> {
  const entry = fileURLToPath(new URL('./host.mjs', import.meta.url));
  const child = childProcess.fork(entry, args, {
    execArgv: [],
    // #1739: Keep the host alive when its Windows launcher exits.
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    serialization: 'advanced',
  });
  child.unref();
  let inherited = false;
  try {
    const message = await bootstrap(child) as { kind: string; code?: string; message?: string };
    if (message.kind === 'startupFailed') {
      // #1739: Only the child's ownership failure authorizes a single contender probe.
      if (message.code === 'EADDRINUSE') return (await probe(endpoint, install, local.installId, client)) ?? busy();
      return fail({ kind: 'failed', message: message.message ?? 'The test host failed during startup.' });
    }
    let remote: Hello;
    try {
      remote = validateHello(message, local);
    } catch {
      await stopIncompatibleChild(child);
      return unavailable('The started host did not provide a compatible hello.');
    }
    if (client === 'desktop') {
      const connection = privateBridge(child, remote);
      try {
        await send(child, local);
        inherited = true;
        return ok(connection);
      } catch (error) {
        await connection.close();
        throw error;
      }
    }
    const attached = await probe(endpoint, install, local.installId, client);
    return attached ?? unavailable('The started host is no longer available.');
  } finally {
    // #1739: Only a successful private connection keeps the inherited channel.
    if (!inherited && child.connected) child.disconnect();
  }
}

export async function connectOrStart(install: Install, client: Client): Promise<Result<HostConnection>> {
  if (client === 'outside' && !control.desktop.outsideAccess) return unavailable('Outside access is disabled.');
  try {
    const endpoint = await ownershipEndpoint(install);
    const local: Hello = {
      kind: 'hello', version: WIRE_VERSION, installId: await installIdentity(install), epoch: null,
    };
    const attached = await probe(endpoint, install, local.installId, client);
    if (attached) return attached;
    const args = await launchArgs(install, client);
    if (!args) return unavailable('Saved settings, a Punchlist folder and LibreOffice are required.');
    return await launch(args, endpoint, install, local, client);
  } catch (error) {
    return failedWith('Could not start the test host', error);
  }
}
