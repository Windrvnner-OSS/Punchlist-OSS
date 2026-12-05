import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { afterEach, expect, vi } from 'vitest';
import { build, type Plugin } from 'vite';
import { Store } from '../../src/app/store';
import { composeBackend } from '../../src/backend/compose';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { StandInService } from '../../src/backend/service';
import { windowLocal } from '../../src/backend/windowLocal';
import { ownershipEndpoint } from '../../src/host/ownership';
import { saveSharedFolder } from '../../src/desktop/host';
import type { Operation, Question } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import type { connectOrStart } from '../../src/host/connect';
import { resolveInstall } from '../../src/host/install';
import { hostServices } from '../../src/host/runtime';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildHost } from '../../scripts/host-build.mjs';
// @ts-expect-error The caller and control fixture run as standalone JavaScript.
import { messages, socketMessages } from './hostFixturePeers.mjs';
import { normalizeFixtureSource, replaceFixtureSource as replace } from './fixtureSource';

const resources: (() => void | Promise<unknown>)[] = [];

afterEach(async () => {
  for (const clean of resources.splice(0).reverse()) await clean();
});

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export async function fixtureConnector(directory: string): Promise<typeof connectOrStart> {
  const built = await import(pathToFileURL(path.join(directory, 'connect.mjs')).href);
  return built.connectOrStart;
}

export function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), 'punchlist-lifetime-'));
  const install = resolveInstall({ appData: home, env: { PUNCHLIST_HOME: home } });
  const folder = path.join(home, 'shared');
  mkdirSync(folder);
  const { localPath, workPath } = install.places();
  saveSharedFolder(localPath, folder);
  const backendOptions = vi.fn((sharedPath: string) => ({
    sharedPath, localPath, workPath, label: 'Test host', user: () => 'Test user',
    service: new StandInService(() => '', 'Test user'),
  }));
  const clean = () => rmSync(home, { recursive: true, force: true });
  resources.push(clean);
  return { home, folder, install, backendOptions, clean };
}

const fixtureModule = path.resolve('tests/desktop/hostLifecycleProcess.mjs');
export const base = Date.UTC(2026, 11, 3);
// The folder flushes each write to disk. The Windows job measured 277 flushes or replacements of 100 ms to 1.9 s in
// one run (93 s in all, with one busy retry), so a test's time depends on how many writes it makes: real-disk tests
// there ran up to 22 s (under 3 s on Linux), and earlier runs went past the old 30 s. The deadline is about 2.7 times
// the slowest. Bridge and storage-writer tests that write real files use it too: one Windows run took 15 s or more
// for a test that takes 1.4 to 6 s in other runs, and another 8 s for one that takes under 1.2 s.
export const processTimeout = 60_000;
// A host test that converts a workbook launches LibreOffice 6 to 8 times; the Windows job measured 0.6 to 1 s for a
// read and 1.2 to 4.5 s for a workbook write per launch, and 8 to 15 s per test (14 to 22 s on a busier run), against
// under 4 s on Linux. The deadline is about 2.7 times the slowest of these (22 s).
export const workbookTimeout = 60_000;
export let output: string;

// @ts-expect-error The injected clock runs as standalone JavaScript.
export { fakeTime } from './hostLifecycleProcess.mjs';
export { gate } from '../fixtures/gate';

const fixtureImports = `
        import {
          setup, instrumentBackend, storeRequest, setupEchoPeer, holdViewReply,
        } from '../../tests/desktop/hostLifecycleProcess.mjs';
        import { unattendedRequest } from '../../tests/desktop/hostWorkActions.ts';
        import { createPrivateViewPeer as createEchoPeer } from './privateView';
        import { createCatalogSession as windowSession } from '../app/dispatchCatalog';
        let setupCalls = 0;
        const fixtureRequest = (runtime, args) => {
          const [name, input] = args;
          if (name === 'window confirmation') {
            const touched = async () => {
              setupCalls++;
              return ok(undefined);
            };
            runtime.store.services.signin = { status: touched, signIn: touched, paste: touched };
            runtime.store.services.place = { get: touched, use: touched };
            fixture.window = windowSession(runtime.store, { kind: 'desktop', window: true });
            return fixture.window.dispatch({ name: 'DeleteQuestion', input });
          }
          if (name === 'setup calls') return ok(setupCalls);
          return unattendedRequest(runtime, args) ?? storeRequest(runtime, args);
        };
        let fixture;
        const catalogGate = async (method, payload, accept) => {
          if (method === 'catalog.dispatch' && process.env.PUNCHLIST_FIXTURE_CATALOG_BARRIER === 'throw') {
            throw new Error('Fixture catalog failure');
          }
          if (method !== 'catalog.dispatch' || payload?.name !== 'EditQuestionField'
            || process.env.PUNCHLIST_FIXTURE_CATALOG_BARRIER !== 'before') {
            return accept();
          }
          fixture.control.send('catalog preaccept');
          await fixture.control.next('release catalog');
          const result = await accept();
          fixture.control.send('catalog preaccept finished', result);
          return result;
        };
        const pendingGate = async (request, peer, host, respond) => {
          if (request.payload?.service === 'fixture') {
            if (request.payload.args[0] === 'preaccept') {
              fixture.control.send('preaccept');
              await fixture.control.next('release');
              request.payload.args[0] = 'edit';
            }
            const admitted = host.accept(async (runtime) => {
              if (request.payload.args[0] === 'before Store') {
                fixture.control.send('before Store');
                await fixture.control.next('release before Store');
                request.payload.args[0] = 'edit';
              }
              return fixtureRequest(runtime, request.payload.args);
            }, peer.signal);
            fixture.control.send('private admitted');
            const result = await admitted;
            fixture.control.send('private result', { connected: process.connected, result });
            if (fixture.responses) {
              setImmediate(() => fixture.control.send('sent after abort', fixture.responses));
            }
            return { ok: true, value: result };
          }
          return catalogGate(request.method, request.payload,
            () => host.accept(async (runtime) => ok(await respond(runtime, request)), peer.signal));
        };
      `;

function instrumentRequests(source: string) {
  source = replace(source, 'assertControl();', 'assertControl(); fixture = await setup();');
  source = replace(source, 'await writeFrame(socket, { kind:', `
    if (process.env.PUNCHLIST_FIXTURE_HOLD_PUBLIC) {
      fixture.control.send('public request');
      await fixture.control.next('release public');
    }
    await writeFrame(socket, { kind:
  `);
  source = replace(source, 'socket.destroy();\n  }\n}', `socket.destroy();
    fixture.control.send('public retired');
  }
  }`);
  source = replace(source, '    peer.abort();', "    peer.abort(); fixture.control.send('detach');");
  source = replace(source, '    send: (frame) => new Promise<void>((resolve, reject) => {', `
    send: async (frame) => {
      await holdViewReply(fixture, frame);
      return new Promise<void>((resolve, reject) => {
  `);
  source = replace(source, '    }),\n  });\n  const stopRuntime', '    });\n    },\n  });\n  const stopRuntime');
  source = replace(source, 'backendOptions: (sharedPath, person) => hostBackendOptions({', `
    backendOptions(sharedPath, person) {
      fixture.folder = sharedPath;
      fixture.control.send('composed', sharedPath);
      return hostBackendOptions({
  `);
  source = replace(source, '      }),\n      storeServices: hostServices,', `
      });
    },
    time: fixture.time,
    storeServices(backend) {
      const clock = instrumentBackend(fixture, backend, (error) => ({ ok: false, error }));
      return { ...hostServices(backend), clock };
    },
  `);
  const outside = 'await host.accept(async (runtime) => ok(await catalog(runtime, { method, payload, bytes })),';
  const publicAccept = outside + ' peer.signal)';
  source = replace(source, publicAccept, `await catalogGate(method, payload, () => ${publicAccept.slice(6)})`);
  source = replace(source, 'const detach = () => peer.abort();', `const detach = () => {
    if (peer.signal.aborted) return;
    peer.abort();
    if (process.env.PUNCHLIST_FIXTURE_CATALOG_BARRIER) fixture.control.send('public detach');
  };`);
  const admit = 'const reply = host.accept(async (runtime) => ok(await respond(runtime, request.data)),';
  source = replace(source, admit + ' peer.signal)', 'const reply = pendingGate(request.data, peer, host, respond)');
  return source;
}

function instrumentShutdown(source: string) {
  source = replace(source, "process.once('disconnect', detach);", `
    process.once('disconnect', detach);
    return receive;
  `);
  source = replace(source, 'void shutdown().catch(reportFailure);', `
    return shutdown().catch(reportFailure);
  `);
  source = replace(source, 'await owner.close();', 'await owner.close(); fixture.control.stream.end();');
  source = replace(source, '    privatePeer(local, host, shutdown);', `
    const receive = privatePeer(local, host, shutdown);
    setupEchoPeer(fixture.control, host, createEchoPeer);
    fixture.control.send('ready', local.epoch);
    (async () => {
      for (;;) {
        const { kind, value } = await fixture.control.next('command');
        if (kind === 'arm') fixture.control.arm(value);
        else if (kind === 'advance') fixture.time.advance(value);
        else if (kind === 'close') {
          void receive('shutdown');
          const first = shutdown();
          fixture.control.send('shutdown started', first === shutdown());
          continue;
        }
        else if (kind === 'abort peer') {
          // #1739: Retire the real peer while leaving IPC connected to expose late sends.
          fixture.responses = [];
          const send = process.send.bind(process);
          process.send = (message, ...args) => {
            if (message.kind === 'response') fixture.responses.push(message);
            return send(message, ...args);
          };
          if (value === 'error') process.emit('error', Object.assign(new Error('read ECONNRESET'), {
            code: 'ECONNRESET',
          }));
          else process.emit('disconnect');
        }
        else if (kind === 'hold view response') {
          fixture.holdViewResponse = true;
          fixture.control.send('fixture result', { ok: true, value: true });
        }
        else if (kind === 'switch') fixture.control.send('fixture result', await host.changeFolder(value));
        else if (kind === 'work calls') fixture.control.send('fixture result', ok(fixture.workCalls));
        else {
          const result = await host.accept((runtime) => fixtureRequest(runtime, [kind, value]));
          fixture.control.send('fixture result', result);
        }
        fixture.control.send('ack');
      }
    })();
  `);
  return source;
}

function instrumentConnector(source: string) {
  source = replace(source, 'child.unref();', `
    child.unref();
    if (process.env.PUNCHLIST_FIXTURE_PORT && process.send) {
      process.send({ kind: 'host pid', value: child.pid });
      child.once('exit', (code, signal) => process.send({ kind: 'host exit', value: { code, signal } }));
    }
  `);
  source = replace(source, '  return bridge(remote, {\n    send: (request) => send(child, request),', `
    const fixtureView = fixtureViewBridge((request) => {
      void send(child, request).catch((error) => fixtureView.lost(error));
    });
    child.on('message', (frame) => fixtureView.frame(frame));
    child.once('disconnect', () => fixtureView.lost(new Error('Fixture host IPC closed.')));
    child.once('error', (error) => fixtureView.lost(error));
    return { fixtureView, ...bridge(remote, {
      send: (request) => send(child, request),
  `);
  source = replace(source, 'if (child.connected) child.disconnect();\n    },\n  });',
    'if (child.connected) child.disconnect();\n    },\n  }) };');
  return `
    import { fixtureViewBridge } from '../../tests/desktop/hostFixturePeers.mjs';
    export { connectHostView } from '../shell/hostBridge';
  ` + source;
}

const SIGNED_OUT_HOLDER = 'const holder = tokenHolder({ waitMs: 0, needed: () => asked.renew?.() });';

/**
 * Fixture hosts start signed in, because nobody signed in leaves a host read-only (decisions: Intelligence sign-in);
 * the sign-in tests start them signed out.
 */
export function instrumentHostLifecycle(outside = true, signedIn = true) {
  return {
    name: 'host-lifecycle-fixture',
    enforce: 'pre',
    transform(this: void, source, id) {
      if (outside && id.endsWith('/src/control.ts')) {
        return replace(normalizeFixtureSource(source), 'outsideAccess = flag(false', 'outsideAccess = flag(true');
      }
      if (id.endsWith('/src/host/connect.ts')) {
        return instrumentConnector(source);
      }
      if (id.endsWith('/src/host/runtime.ts')) {
        const instrumented = replace(source, 'attachView: view.attachView,', `
          attachView: (send) => countAttachment(store, view.attachView, send),
        `);
        return `import { countAttachment } from '../../tests/desktop/hostLifecycleProcess.mjs';\n` + instrumented;
      }
      if (!id.endsWith('/src/host/main.ts')) return;
      const fixtureSource = normalizeFixtureSource(source);
      const held = signedIn
        ? replace(fixtureSource, SIGNED_OUT_HOLDER, `${SIGNED_OUT_HOLDER} holder.set('fixture-key');`)
        : fixtureSource;
      return fixtureImports + instrumentShutdown(instrumentRequests(held));
    },
  } satisfies Plugin;
}

export async function buildFixture(outside = true, signedIn = true) {
  mkdirSync('out', { recursive: true });
  output = mkdtempSync(path.resolve('out/host-lifecycle-'));
  const plugins = [instrumentHostLifecycle(outside, signedIn)];
  await buildHost(output, plugins);
  await build({
    configFile: false, envDir: false, logLevel: 'warn', publicDir: false, plugins,
    build: {
      outDir: output, emptyOutDir: false, target: 'node22', ssr: 'src/host/connect.ts',
      rollupOptions: { output: { entryFileNames: 'connect.mjs' } },
    },
  });
  return output;
}

export function cleanFixture(directory = output) {
  if (directory) rmSync(directory, { recursive: true, force: true });
}

async function launchFixtureCaller(
  options: ReturnType<typeof fixture>, time = base,
  extra: NodeJS.ProcessEnv = {}, directory = output,
) {
  const server = createServer();
  resources.push(() => { server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const connected = once(server, 'connection');
  const port = (server.address() as { port: number }).port;
  const caller = fork(fixtureModule, [path.join(directory, 'connect.mjs'), options.home], {
    execArgv: [],
    serialization: 'advanced',
    env: {
      ...process.env, PUNCHLIST_FIXTURE_PORT: String(port), PUNCHLIST_FIXTURE_TIME: String(time),
      PUNCHLIST_FIXTURE_SHARED: options.folder, ...extra,
    },
  });
  const ipc = messages(caller, (message: object) => caller.send(message));
  caller.on('message', ipc.receive);
  const callerExit = once(caller, 'exit');
  resources.push(async () => {
    if (caller.exitCode === null && caller.signalCode === null) caller.kill('SIGKILL');
    await callerExit;
  });
  return { server, connected, caller, ipc, callerExit };
}

export async function processHost(
  options: ReturnType<typeof fixture>, time = base,
  extra: NodeJS.ProcessEnv = {}, beforeHello?: (control: ReturnType<typeof socketMessages>) => Promise<void>,
  directory = output,
) {
  const { server, connected, caller, ipc, callerExit } = await launchFixtureCaller(options, time, extra, directory);
  const hostExit = ipc.next('host exit');
  const died = () => { throw new Error('Fixture host exited before opening its control channel'); };
  const pid = await Promise.race([ipc.next('host pid'), callerExit.then(died)]) as number;
  const [socket] = await Promise.race([connected, hostExit.then(died), callerExit.then(died)]) as [Socket];
  const control = socketMessages(socket);
  // #1739: events.once rejects on a reset; a force-killed host resets the connection on Windows
  const eof = new Promise<void>((resolve) => { socket.once('close', () => resolve()); });
  const endpoint = await ownershipEndpoint(options.install);
  resources.push(async () => {
    if (!socket.destroyed) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      socket.destroy();
      await eof;
    }
    if (process.platform !== 'win32') rmSync(path.dirname(endpoint), { recursive: true, force: true });
  });
  server.close();
  await beforeHello?.(control);
  const hello = await Promise.race([ipc.next('bootstrap'), callerExit.then(died)]);
  expect(hello).toMatchObject({ ok: true });
  const command = async (kind: string, value?: unknown) => {
    control.send('command', { kind, value });
    if (kind !== 'close') await control.next('ack');
  };
  return {
    control, ipc, caller, callerExit, hostExit, eof, pid, command, hello,
    async close() {
      if (!socket.destroyed) {
        control.send('release');
        control.send('release before Store');
        control.send('release cached');
        control.send('release public');
        control.send('release catalog');
        control.send('release answer');
        control.send('release suggestion');
        control.send('release all drafts');
        control.send('release busy log');
        await command('close');
        await eof;
      }
      if (caller.exitCode === null && caller.signalCode === null) caller.kill();
      await callerExit;
    },
  };
}

export async function seed(
  options: ReturnType<typeof fixture>,
  dealFields: { technology?: string } = {},
  beforeCreate?: (store: Store) => Promise<void>,
  moreQuestions: string[] = [],
) {
  const backend = composeBackend(options.backendOptions(options.folder));
  const local = windowLocal(nodeFolder(options.install.windowPath), () => undefined);
  const store = new Store({ ...hostServices(backend), local });
  try {
    await store.boot();
    await beforeCreate?.(store);
    resultValue(await store.dispatch(store.commandNamed('CreateDeal')!, {
      name: 'Journal fixture', folders: [], ...dealFields,
    }));
    const dealId = Object.keys(store.get().deals)[0];
    resultValue(await store.dispatch(store.commandNamed('CreateQuestion')!, { dealId, text: 'Original' }));
    const questionId = Object.keys(store.get().questions)[0];
    for (const text of moreQuestions) {
      resultValue(await store.dispatch(store.commandNamed('CreateQuestion')!, { dealId, text }));
    }
    return { dealId, questionId, field: 'text', value: 'Edited' };
  } finally {
    await store.quiesce();
    store.closing();
    store.dispose();
    await backend.close();
  }
}

export async function readDurable(options: ReturnType<typeof fixture>, questionId: string) {
  const backend = composeBackend(options.backendOptions(options.folder));
  try {
    const question = resultValue(await backend.repo.get('question', questionId));
    const journal = resultValue(await backend.repo.list('op'));
    const edit = journal.find((entry) => (entry.envelope.data as Operation).command === 'EditQuestionField');
    if (!question) throw new Error(`Fixture question ${questionId} was not found`);
    const audit = resultValue(await backend.repo.audit(questionId));
    const text = (question.envelope.data as Question).text;
    return { text, edit, operation: edit?.envelope.data as Operation, audit };
  } finally {
    await backend.close();
  }
}

export async function beginEdit(
  host: Awaited<ReturnType<typeof processHost>>, input: Awaited<ReturnType<typeof seed>>, mode: string,
) {
  await host.command('load', input.dealId);
  await host.control.next('fixture result');
  await host.command('arm', mode);
  host.ipc.send('command', { kind: 'edit', value: input, id: 'edit' });
  await host.control.next('pending');
}

export async function undo(host: Awaited<ReturnType<typeof processHost>>, id: string) {
  await host.command('undo', id);
  expect(await host.control.next('fixture result')).toMatchObject({ ok: true });
}

export async function fixtureCall(host: Awaited<ReturnType<typeof processHost>>, kind: string, value?: unknown) {
  await host.command(kind, value);
  return resultValue(await host.control.next('fixture result'));
}

