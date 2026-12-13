import childProcess, { type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { opendir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostBuildId } from './buildId';
import { control } from '../control';
import {
  errorText, fail, failedWith, failureText, invalid, ok, settled, unavailable, type Result,
} from '../domain/result';
import { chained, expected, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { sleep } from '../backend/sleep';
import type { ConfirmationAnswer } from '../app/actionConfirmation';
import type { CatalogDescription } from '../app/catalog';
import type { CatalogRequest, ActionOutcome } from '../app/dispatchCatalog';
import type { FileGrant, FileStageReply } from './fileGrants';
import type { Install } from './install';
import { savedSharedFolderProblem } from './platform';
import type { StopResult } from './stopPeer';
import { connectLocal } from './localSocket';
import { beginHostLog, clearStarting, closeHostLog, startFailureText, wedgedStart, type HostLogFile } from './hostLog';
import { LATE, settledWithin } from './boundedWait';
import { endProcess } from './endProcess';
import { holdsProcess } from '../backend/processIdentity';
import { ownershipAddress } from './ownership';
import { receivePublicHello } from './publicHello';
import { readPublicHostKey } from './publicHostKey';
import {
  FILE_CHUNK_BYTES, MAX_HELLO_BYTES, readFrames, validateHello, wirePayload, WIRE_VERSION, writeFrame,
  type Hello, type PublicHostHello, type WireFrame,
} from './socketFrames';

type Request = Omit<Extract<WireFrame, { kind: 'request' }>, 'payload'> & { payload: unknown };

type StageFile = (file: { name: string; bytes: Uint8Array }) => Promise<Result<{ fileGrant: FileGrant }>>;

export interface HostConnection {
  installId: string;
  epoch: string;
  /** #1958: the build of the host answering (`hostBuildId`) */
  build: string;
  catalog: {
    describe(): Promise<Result<CatalogDescription[]>>;
    stageFile: StageFile;
    dispatch(request: CatalogRequest): Promise<Result<ActionOutcome>>;
    confirm(receipt: string, answer: ConfirmationAnswer): Promise<Result<ActionOutcome>>;
  };
  stop(): Promise<StopResult>;
  close(): Promise<void>;
}

type Channel = {
  send(request: Request): Promise<void>;
  receive(response: (message: WireFrame) => void, lost: (cause?: unknown) => void): void;
  close(): void;
  closed: Promise<void>;
};

const connectionMessage = (message: string, cause?: unknown) =>
  cause === undefined ? message : `${message} (${errorText(cause)})`;
const unreachable = (cause?: unknown) =>
  fail({ kind: 'unreachable', message: connectionMessage('The Punchlist host connection closed.', cause) });
const busy = (cause?: unknown) =>
  fail({ kind: 'rejected', reason: 'busy', message: connectionMessage('The host endpoint is occupied.', cause) });
/** The busy results whose connection was closed before hello: a host that is ending or still starting does that. */
const closedBeforeHello = new WeakSet<object>();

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
function* fileChunks(bytes: Uint8Array) {
  const length = bytes.byteLength;
  const chunked = length > FILE_CHUNK_BYTES;
  for (let offset = 0; ; offset += FILE_CHUNK_BYTES) {
    const end = Math.min(offset + FILE_CHUNK_BYTES, length);
    yield { chunk: chunked ? bytes.subarray(offset, end) : bytes, last: end === length, offset, end, chunked };
    if (end === length) return;
  }
}

function fileStager(request: SendRequest): StageFile {
  async function stage({ name, bytes }: Parameters<StageFile>[0]): ReturnType<StageFile> {
    try {
      if (bytes === undefined) return fail(invalid('A file name and contents are required'));
      for (const { chunk, last, offset, end, chunked } of fileChunks(bytes)) {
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

type Pending = Map<string, { settle(response: unknown): void; stop: boolean }>;

function receiveResponses(pending: Pending, onSignInWait?: () => void) {
  return (frame: WireFrame) => {
    if (frame.kind !== 'response' && frame.kind !== 'waitingForSignIn') return;
    const request = pending.get(frame.id);
    if (!request) return;
    if (frame.kind === 'waitingForSignIn') {
      if (!request.stop) onSignInWait?.();
      return;
    }
    // The stop request first acknowledges, then settles after the listener releases ownership.
    if (request.stop && frame.payload === null) return;
    request.settle(frame.payload);
    pending.delete(frame.id);
  };
}

/** How long a start may take: `timings.hostStart` for the host's hello, `timings.hostHello` for the exchange. */
const startingMs = () => control.timings.hostStart + control.timings.hostHello;

/** How long `stop host` waits: the host's own drain bound (`processLifecycle.ts`) and the time to hear it end. */
const stopWaitMs = () => control.timings.modelWait + control.timings.hostStopGrace + control.timings.hostHello;

/** A host that ended, or stayed silent past its own bound, before it confirmed the stop. */
const endedUnconfirmed = (logFolder: string, cause?: string) => unavailable(
  `The Punchlist host ended without confirming that it stopped${cause ? ` (${cause})` : ''}; `
  + `its log is in ${logFolder}, in the files host.<id>.log.`);

function catalogConnection(
  remote: Pick<PublicHostHello, 'installId' | 'epoch' | 'build'>, channel: Channel, logFolder: () => string,
  onSignInWait?: () => void,
): HostConnection {
  let lost: { cause: unknown; failure: Result<never> } | undefined;
  const pending: Pending = new Map();
  const close = (cause?: unknown) => {
    if (lost) {
      if (cause !== undefined && cause !== lost.cause) noted(cause, 'after the host connection closed');
      return;
    }
    lost = { cause, failure: unreachable(cause) };
    for (const { settle } of pending.values()) settle(lost.failure);
    pending.clear();
    channel.close();
  };
  channel.receive(receiveResponses(pending, onSignInWait), close);
  const request: SendRequest = (method, payload, bytes) => {
    if (lost) return Promise.resolve(lost.failure);
    if (!wirePayload.safeParse(payload).success) {
      return Promise.resolve(fail(invalid('Invalid catalog payload')));
    }
    const id = randomUUID();
    return new Promise((resolve) => {
      pending.set(id, { settle: resolve, stop: method === 'host.stop' });
      const frame = { kind: 'request' as const, id, method, payload, ...(bytes === undefined ? {} : { bytes }) };
      void channel.send(frame).catch(close);
    });
  };
  return {
    installId: remote.installId,
    epoch: remote.epoch,
    build: remote.build,
    catalog: {
      describe: () => request('catalog.describe', null) as Promise<Result<CatalogDescription[]>>,
      stageFile: fileStager(request),
      dispatch: (input) => request('catalog.dispatch', input) as Promise<Result<ActionOutcome>>,
      confirm: (receipt, answer) => request('catalog.confirm', { receipt, answer }) as Promise<Result<ActionOutcome>>,
    },
    async stop() {
      const answered = await settledWithin(request('host.stop', null) as Promise<StopResult>, stopWaitMs());
      if (answered === LATE) {
        close();
        return endedUnconfirmed(logFolder());
      }
      // A connection that closed with no answer is a host that ended mid-stop, not an unreachable one.
      if (answered === lost?.failure && !answered.ok) {
        return endedUnconfirmed(logFolder(), failureText(answered.error));
      }
      // On Windows the last pipe handle must close before a new first instance can bind: a host that answered but
      // has not closed its end yet does not keep this end open.
      if (answered.ok && answered.value !== 'alreadyStopping') {
        if ((await settledWithin(channel.closed, control.timings.hostHello)) === LATE) close();
      }
      return answered;
    },
    close: async () => close(),
  };
}

interface ProbeOptions {
  lifecycle?: true;
  onSignInWait?: () => void;
}

async function probe(
  endpoint: string, install: Install, installId: string, options: ProbeOptions = {},
): Promise<Result<HostConnection> | null> {
  let peer: Awaited<ReturnType<typeof connectLocal>>;
  try {
    peer = await connectLocal(endpoint);
  } catch (error) {
    if (isKind(error, 'ENOENT', 'ECONNREFUSED')) {
      expected(error, 'ENOENT', 'ECONNREFUSED');
      return null;
    }
    return unavailable(`The host endpoint could not be accessed: ${errorText(error)}`);
  }

  const closed = new Promise<void>((resolve) => { peer.once('close', resolve); });
  const frames = readFrames(peer, MAX_HELLO_BYTES);
  let destroyedHere = false;
  try {
    const remote = await receivePublicHello(peer, frames, installId,
      () => readPublicHostKey(install, installId), options.lifecycle);
    return ok(catalogConnection(remote, {
      send: async (request) => writeFrame(peer, { ...request, payload: wirePayload.parse(request.payload) }),
      receive(response, lost) {
        void (async () => {
          for await (const frame of frames) response(frame);
        })().then(() => lost(), (error) => {
          // Destroying our own socket interrupts a read that was waiting for another frame.
          if (destroyedHere && isKind(error, 'ERR_STREAM_PREMATURE_CLOSE')) {
            expected(error, 'ERR_STREAM_PREMATURE_CLOSE');
          } else {
            lost(error);
          }
        });
      },
      close: () => {
        destroyedHere = !peer.destroyed;
        peer.destroy();
      },
      closed,
    }, () => install.places().localPath, options.onSignInWait));
  } catch (error) {
    peer.destroy();
    if (isKind(error, 'ETIMEDOUT')) return busy(error);
    if (isKind(error, 'EOF', 'ECONNRESET', 'EPIPE')) {
      const closed = busy(error);
      closedBeforeHello.add(closed);
      return closed;
    }
    // The host's own words say why the hello was refused (Decision: No error is thrown away).
    return unavailable(`The host did not provide a compatible hello: ${errorText(error)}`);
  }
}

/** An absent or overlapping folder starts in setup mode. Other unreadable folders refuse startup (#1739, #2108). */
export async function launchArgs(install: Install): Promise<string[] | null> {
  try {
    const places = install.places();
    const overlap = savedSharedFolderProblem(places, install.preferencesPath);
    if (overlap) noted(new Error(overlap), 'checking the saved Punchlist folder');
    const sharedPath = !overlap && places.sharedPath;
    if (sharedPath) await (await opendir(sharedPath)).close();
    const soffice = install.soffice();
    if (!soffice) return null;
    // A found path is already absolute; resolving it as text would rewrite a `..` that follows a link.
    const args = [path.resolve(install.home), path.isAbsolute(soffice) ? soffice : path.resolve(soffice)];
    return sharedPath ? args : [...args, 'setup'];
  } catch (error) {
    throw chained('Could not determine the Punchlist host launch arguments', error);
  }
}

/** Tell a child to end (SIGTERM, then SIGKILL after the stop wait) and say what became of it. */
async function endChild(child: ChildProcess): Promise<string> {
  if (child.pid === undefined) return '';
  try {
    await endProcess(child.pid, stopWaitMs(), () => child.exitCode === null && child.signalCode === null);
    return '';
  } catch (error) {
    return `; it could not be ended: ${errorText(error)}`;
  }
}

/**
 * The first message of the host, within `timings.hostStart` plus `timings.hostHello`. A host still silent then is
 * ended (`endChild`) before the failure is reported, so the end is not left to a CLI that may already be gone.
 */
function bootstrap(child: ChildProcess): Promise<unknown> {
  const waitMs = startingMs();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      // The end we are about to cause is no surprise disconnect, and a hello now no longer counts.
      child.off('disconnect', lost);
      child.off('message', receive);
      void endChild(child).then((outcome) => {
        error(new Error(`The Punchlist host did not say hello within ${waitMs} ms and was told to end${outcome}`));
      });
    }, waitMs);
    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', receive);
      child.off('disconnect', lost);
      child.off('error', error);
      // #1739: The launcher still owns late child IPC errors after bootstrap.
      child.on('error', (cause) => noted(cause, 'handling late host startup IPC'));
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

async function stopIncompatibleChild(child: ChildProcess): Promise<void> {
  // #1739: Only the incompatible child we launched is stopped. Ownership remains with the host process.
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  // The host drains before it exits, which its own bound limits; a child that outlasts it is killed.
  await endProcess(child.pid as number, stopWaitMs(), () => child.exitCode === null && child.signalCode === null);
  await exited;
}

/** The host's first message; a failure to get one carries what the host printed (Decision: no error is thrown away). */
async function startedWithin(child: ChildProcess, started: HostLogFile) {
  try {
    return await bootstrap(child) as { kind: string; code?: string; message?: string };
  } catch (error) {
    throw chained(startFailureText(started, 'Waiting for the Punchlist host to say hello failed.'), error);
  }
}

/** Pause between tries while a host that just ended still holds the endpoint (Windows keeps a pipe name briefly). */
const LINGERING_NAME_PAUSE_MS = 200;

/**
 * Probes the endpoint; a connection closed before hello means its host is ending or still starting (a host drops
 * connections until it is ready), so the probe is repeated until `timings.hostHello` has passed. A host that stays
 * silent, or still drops connections after that, is occupied.
 */
async function probeSettled(
  endpoint: string, install: Install, installId: string, options: ProbeOptions,
): Promise<Result<HostConnection> | null> {
  const giveUp = Date.now() + control.timings.hostHello;
  for (;;) {
    const result = await probe(endpoint, install, installId, options);
    if (result === null || !closedBeforeHello.has(result) || Date.now() >= giveUp) return result;
    await sleep(LINGERING_NAME_PAUSE_MS);
  }
}

/**
 * Starts a host; when the new host cannot take the endpoint name and nothing answers on it, the name is the leftover
 * of a host that just ended (VS Code's `claimInstance` tells a live owner from a dead one the same way: it connects).
 * The start is tried again until `timings.hostHello` has passed, then the endpoint is reported occupied.
 */
async function launchPastLingeringName(
  args: string[], endpoint: string, install: Install, local: Hello, onSignInWait?: () => void,
): Promise<Result<HostConnection>> {
  const giveUp = Date.now() + control.timings.hostHello;
  for (;;) {
    const result = await launch(args, endpoint, install, local, onSignInWait);
    if (!('lingeringCause' in result)) return result;
    if (Date.now() >= giveUp) return busy(result.lingeringCause);
    await sleep(LINGERING_NAME_PAUSE_MS);
  }
}

/** The new host's connection or failure, or the bind diagnostic when nothing answers on its held endpoint. */
async function launch(
  args: string[], endpoint: string, install: Install, local: Hello, onSignInWait?: () => void,
): Promise<Result<HostConnection> | { lingeringCause: string }> {
  const entry = hostEntry();
  // What the host writes from its first instruction is kept in its own log file, so a start that fails shows why.
  const started = beginHostLog(install.places().localPath, control.debug.hostLogBytes, startingMs());
  let child: ChildProcess;
  try {
    child = childProcess.fork(entry, args, {
      execArgv: [],
      // #1739: Keep the host alive when its Windows launcher exits.
      detached: true,
      windowsHide: true,
      stdio: ['ignore', started.fd, started.fd, 'ipc'],
      serialization: 'advanced',
    });
  } catch (error) {
    closeHostLog(started.fd);
    throw error;
  }
  closeHostLog(started.fd);
  child.unref();
  try {
    const hello = await settled(async () => ok(await startedWithin(child, started)), (error) =>
      unavailable(`Could not start the Punchlist host: ${errorText(error)}`));
    if (!hello.ok) return hello;
    const message = hello.value;
    if (message.kind === 'startupFailed') {
      // #1739: Only the child's ownership failure authorizes a single contender probe.
      if (message.code === 'EADDRINUSE') {
        const owner = await probe(endpoint, install, local.installId, { onSignInWait });
        return owner ?? { lingeringCause: message.message ?? message.code };
      }
      const reason = message.message ?? 'The Punchlist host failed during startup.';
      return fail({ kind: 'failed', message: startFailureText(started, reason) });
    }
    try {
      validateHello(message, local);
    } catch (error) {
      await stopIncompatibleChild(child).catch((cause) => noted(cause, 'stopping an incompatible child'));
      return unavailable(`The started host did not provide a compatible hello: ${errorText(error)}`);
    }
    const connected = await probe(endpoint, install, local.installId, { onSignInWait });
    return connected ?? unavailable('The started host is no longer available.');
  } finally {
    if (child.connected) child.disconnect();
  }
}

async function connectionAddress(install: Install) {
  const { endpoint, installId } = await ownershipAddress(install);
  const local: Hello = { kind: 'hello', version: WIRE_VERSION, installId, epoch: null };
  return { endpoint, local };
}

/** Connect only to a running owner. An occupied or inaccessible endpoint is not an absent host. */
export async function connectIfRunning(
  install: Install,
): Promise<Result<Pick<HostConnection, 'stop' | 'close'>> | null> {
  if (!control.host.outsideAccess) return unavailable('Outside access is disabled.');
  try {
    const { endpoint, local } = await connectionAddress(install);
    return await probe(endpoint, install, local.installId, { lifecycle: true });
  } catch (error) {
    return failedWith('Could not connect to the Punchlist host', error);
  }
}

const isBusy = (result: Result<unknown> | null) =>
  result !== null && !result.ok && result.error.kind === 'rejected' && result.error.reason === 'busy';

/** End a host whose start has outlasted its time without becoming ready; true when there was one. */
async function endWedgedStart(install: Install): Promise<boolean> {
  const folder = install.places().localPath;
  const wedged = wedgedStart(folder, new Date(), startingMs());
  if (wedged === null) return false;
  const { pid, start } = wedged;
  await endProcess(pid, stopWaitMs(), () => holdsProcess(pid, start));
  // The mark is the only record of a host that still holds the endpoint, so it goes only once that host is gone.
  if (holdsProcess(pid, start)) throw new Error(`The Punchlist host (pid ${pid}) did not end when told to`);
  clearStarting(folder, pid);
  return true;
}

/** The entry file a started host runs, whose bytes name its build (#1958). */
const hostEntry = () => fileURLToPath(new URL('./host.mjs', import.meta.url));

/**
 * #1958: A host left running by another build is stopped, as Turborepo's connector stops a daemon whose version
 * differs, so the command is served by this build. The stop drains the host's pending writes. True when the host was
 * from another build and has stopped, so a host of this build is started; a stop that did not finish is an error.
 */
async function fromOtherBuild(attached: Result<HostConnection>): Promise<boolean> {
  if (!attached.ok || attached.value.build === hostBuildId(hostEntry())) return false;
  const stopped = await attached.value.stop();
  if (!stopped.ok) throw new Error(`A host from another build did not stop: ${failureText(stopped.error)}`);
  await attached.value.close();
  return true;
}

export async function connectOrStart(
  install: Install, onSignInWait?: () => void,
): Promise<Result<HostConnection>> {
  if (!control.host.outsideAccess) return unavailable('Outside access is disabled.');
  try {
    const { endpoint, local } = await connectionAddress(install);
    let attached = await probeSettled(endpoint, install, local.installId, { onSignInWait });
    // A host whose start never finished still holds the endpoint: the next launcher ends it (Turborepo's connector
    // does the same with an unresponsive daemon), and only that. A ready host that is slow to answer stays busy.
    if (isBusy(attached) && await endWedgedStart(install)) {
      attached = await probeSettled(endpoint, install, local.installId, { onSignInWait });
    }
    if (attached && !(await fromOtherBuild(attached))) return attached;
    const args = await settled(async () => ok(await launchArgs(install)), (error) => unavailable(errorText(error)));
    if (!args.ok) return args;
    if (!args.value) return unavailable('Install LibreOffice.');
    return await launchPastLingeringName(args.value, endpoint, install, local, onSignInWait);
  } catch (error) {
    return failedWith('Could not start the Punchlist host', error);
  }
}
