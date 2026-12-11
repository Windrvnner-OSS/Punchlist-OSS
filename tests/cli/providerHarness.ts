import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { noted } from '../../src/ports/errorNotes';
import { runChild, type startChild } from '../processChild';
import { startChildAwaitingMessage } from '../childMessage';
import { runProviderChild } from './providerProcess';
import { projectConversation } from '../../src/backend/conversationReplay';
import { conversationRows, readConversation } from '../../src/backend/conversationSave';
import { parsePublishedName, readSealedSave } from '../../src/backend/sealedSave';
import { replaceFixtureSource } from '../host/fixtureSource';

async function execute(name: string, file: string, args: string[], cwd?: string) {
  const { code, signal, stdout, stderr } = await runChild({ name, file, args, options: { cwd } });
  if (code !== 0) throw new Error(`${name} exited with ${code ?? signal}: ${stdout}${stderr}`);
}
type Api = 'responses' | 'chat';
interface FixtureSettings {
  processWait?: number;
  northNativeTools?: boolean;
  busyTries?: number;
  dropTries?: number;
}
type Provider = 'north' | 'openai' | 'azure' | 'gateway';

async function localHttps(root: string, target: URL) {
  const cert = path.join(root, 'cert.pem');
  const key = path.join(root, 'key.pem');
  await execute('creating the provider proof TLS certificate', 'openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert,
  ]);
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, (incoming, outgoing) => {
    const upstream = request({
      hostname: target.hostname, port: target.port, path: incoming.url,
      method: incoming.method, headers: incoming.headers,
    }, (reply) => {
      outgoing.writeHead(reply.statusCode ?? 500, reply.headers);
      reply.on('error', () => outgoing.destroy());
      reply.pipe(outgoing);
    });
    upstream.on('error', () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    return closed;
  };
  return { origin, cert, close };
}

// The copy of the build script has no models to bundle; calling buildCli leaves them out (npm run cli:build bundles).
const buildWithoutModels = "import { buildCli } from './scripts/cli-build.mjs'; await buildCli('dist-cli');";

async function build(root: string, provider: Provider, address: string, api: Api, settings: FixtureSettings) {
  const source = path.join(root, 'src');
  await Promise.all([
    cp('src', source, { recursive: true }),
    cp('scripts/cli-build.mjs', path.join(root, 'scripts/cli-build.mjs')),
    cp('scripts/bundle-meaning-models.mjs', path.join(root, 'scripts/bundle-meaning-models.mjs')),
    cp('scripts/check-meaning-models.mjs', path.join(root, 'scripts/check-meaning-models.mjs')),
    cp('scripts/fetch-meaning-models.mjs', path.join(root, 'scripts/fetch-meaning-models.mjs')),
    cp('scripts/host-build.mjs', path.join(root, 'scripts/host-build.mjs')),
    cp('package.json', path.join(root, 'package.json')),
  ]);
  const control = path.join(source, 'control.ts');
  const code = await readFile(control, 'utf8');
  const overrides = {
    service: provider, address, api, fast: 'model-fast', standard: 'model-standard', thorough: 'model-thorough',
  };
  const modelLines = Object.entries(overrides).map(([name, value]) =>
    `Object.assign(SPEC.models.${name}, { value: ${JSON.stringify(value)} });`);
  const timingLines = settings.processWait === undefined ? [] : [
    `Object.assign(SPEC.timings.processWait, { value: ${settings.processWait} });`,
  ];
  const retryLines = (['busyTries', 'dropTries'] as const).flatMap((name) => {
    const count = settings[name];
    return count === undefined ? [] : [`Object.assign(SPEC.limits.${name}, { value: ${count} });`];
  });
  const tools = settings.northNativeTools ? [
    "Object.assign(SPEC.models.toolCalls, { value: 'native' });",
    "Object.assign(SPEC.north.hostedTools, { value: ['file_reader'] });",
  ] : [];
  const anchor = 'export const control: Control = valuesOf(SPEC);';
  const sso = 'Object.assign(SPEC.signIn.sso, { value: false });';
  const configured = [...modelLines, ...timingLines, ...retryLines, ...tools, sso, anchor].join('\n');
  await writeFile(control, replaceFixtureSource(code, anchor, configured));
  const args = ['--input-type=module', '-e', buildWithoutModels];
  await execute('building the provider proof CLI', process.execPath, args, root);
}

function run(root: string, env: NodeJS.ProcessEnv, args: string[], input = '', signal?: AbortSignal) {
  return runProviderChild({
    name: 'the provider CLI command to exit',
    file: process.execPath, args: [path.join(root, 'dist-cli/punchlist.mjs'), ...args], options: { env },
  }, input, signal);
}

export async function providerHarness(
  provider: Provider, address: string, api: Api = 'responses', settings: FixtureSettings = {},
) {
  const target = new URL(address);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1') throw new Error('Expected a loopback stand-in');
  await mkdir('out', { recursive: true });
  const root = await mkdtemp(path.resolve('out/provider-'));
  let tls: Awaited<ReturnType<typeof localHttps>> | undefined;
  let host: ReturnType<typeof startChild> | undefined;
  const close = async () => {
    try {
      await host?.stop('provider-host', 'the provider host to drain');
    } finally {
      await tls?.close();
    }
    await rm(root, { recursive: true, force: true });
  };
  try {
    tls = await localHttps(root, target);
    const route = provider === 'azure' ? '/openai/v1' : provider === 'north' ? '' : '/v1';
    await build(root, provider, tls.origin + route, api, settings);
    const home = path.join(root, 'home');
    const shared = path.join(root, 'shared');
    await mkdir(shared);
    await writeFile(path.join(shared, 'changes-fixture.jsonl'), '');
    const env = {
      PATH: process.env.PATH, APPDATA: root, LOCALAPPDATA: root,
      PUNCHLIST_HOME: home, NODE_EXTRA_CA_CERTS: tls.cert,
    };
    // All inputs are already PDFs, so the lazy converter is never called.
    const launch = startChildAwaitingMessage({
      name: 'the provider proof host', kind: 'fork', file: path.join(root, 'dist-cli/host.mjs'),
      args: [home, 'soffice', 'setup'], options: { env, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
    }, 'Host exited during startup');
    host = launch.child;
    const hello = await launch.message;
    if ((hello as { kind?: string })?.kind !== 'hello') throw new Error(JSON.stringify(hello));
    const invoke = (args: string[], input?: string, signal?: AbortSignal) =>
      run(root, env, [...args, '--format', 'json'], input, signal);
    const ok = async (args: string[], input?: string) => {
      const result = await invoke(args, input);
      if (result.code !== 0) throw new Error(`${args[0]} failed: ${result.stdout} ${result.stderr}`);
      return JSON.parse(result.stdout).data;
    };
    const setup = async (key: string) => {
      await ok(['login'], key + '\n');
      await ok(['team', '--folder', shared]);
      await ok(['add', 'deals', '--name', 'Provider Proof', '--folders', '[]']);
      await ok(['open', '1']);
    };
    const saved = async (messageId: string) => {
      const names = (await readdir(shared)).filter((name) => parsePublishedName(name)?.kind === 'conversation');
      const frames = await Promise.all(names.map(async (name) =>
        readSealedSave(await readFile(path.join(shared, name)))));
      const versions = frames.flatMap((save) => conversationRows(save, readConversation(save).by))
        .filter((line) => 'message' in line).filter((line) => line.message.id === messageId);
      return projectConversation(versions).visible.at(-1)?.message;
    };
    return { root, setup, close, ok, invoke, saved };
  } catch (error) {
    try {
      await close();
    } catch (cleanup) {
      noted(cleanup, 'cleaning up the provider fixture after setup failed');
    }
    throw error;
  }
}
