import { processTimeout } from '../deadlines';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect } from 'vitest';
// @ts-expect-error The production CLI builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';
import { build } from 'vite';
import { expected } from '../../src/domain/errors';
import { type ProofHostHandoff, stopDetachedProviderHost } from '../processChild';
import { noted } from '../../src/ports/errorNotes';
import { runProviderChild } from './providerProcess';

type Provider = 'claude' | 'bedrock' | 'vertex' | 'chatgpt';
type Run = (argv: string[], input?: string) => Promise<string>;
type Serve = (request: Request) => Promise<Response | undefined>;
type Invoke = (argv: string[], input?: string) => ReturnType<typeof startCli>;
type ProofCli = { run: Run; home: string; invoke: Invoke };

const vertex = 'https://aiplatform.googleapis.com';
const publisher = '/v1/projects/fixture/locations/global/publishers/anthropic/models';
const addresses: Record<Provider, string> = {
  claude: 'https://api.anthropic.com',
  bedrock: 'https://bedrock-runtime.us-west-2.amazonaws.com',
  vertex: vertex + publisher,
  chatgpt: 'https://api.openai.com',
};
const identity = 'https://auth.openai.com';
const bedrockModels = {
  fast: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  standard: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  thorough: 'us.anthropic.claude-opus-4-5-20251101-v1:0',
};
const bedrockProbe = 'anthropic.claude-3-5-haiku-20241022-v1:0';
export const ACCOUNT_MODELS = { fast: 'plan-small', standard: 'plan-mid', thorough: 'plan-large' };
let bundle: string;

beforeAll(async () => {
  await mkdir('out', { recursive: true });
  bundle = await mkdtemp(path.resolve('out/provider-proof-'));
  await buildCli(bundle);
  await build({
    configFile: false, envDir: false, publicDir: false,
    build: {
      ssr: 'src/backend/processIdentity.ts', outDir: bundle, emptyOutDir: false, target: 'node22',
      rollupOptions: { output: { format: 'cjs', entryFileNames: 'provider-proof-identity.cjs' } },
    },
  });
}, processTimeout);

afterAll(async () => {
  if (bundle) await rm(bundle, { recursive: true, force: true });
}, processTimeout);

function startCli(env: NodeJS.ProcessEnv, argv: string[], input?: string) {
  return runProviderChild({
    name: 'the provider proof CLI command to exit',
    file: process.execPath, args: [path.join(bundle, 'punchlist.mjs'), ...argv], options: { env },
  }, input === undefined ? '' : input + '\n');
}

function serverFor(local: () => string, provider: Provider, serve: Serve, failures: unknown[]) {
  return createServer(async (incoming, outgoing) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const url = new URL(incoming.url ?? '/', local());
      const [, route, ...segments] = url.pathname.split('/');
      const original = new URL('/' + segments.join('/') + url.search,
        route === 'identity' ? identity : addresses[provider]);
      const headers = new Headers(incoming.headers as Record<string, string>);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const response = await serve(new Request(original, { method: incoming.method, headers, body }));
      if (!response) {
        incoming.socket.destroy();
        return;
      }
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      failures.push(error);
      outgoing.destroy();
    }
  });
}

async function stopRecordedHosts(home: string) {
  const records = await readFile(path.join(home, 'pids'), 'utf8').catch((error: unknown) => {
    expected(error, 'ENOENT');
    return '';
  });
  const hosts = records.split('\n').filter(Boolean).map((line) => JSON.parse(line) as ProofHostHandoff);
  await Promise.all(hosts.map((host) => stopDetachedProviderHost(host, `provider proof host ${host.pid}`)));
}

const blockedFile = (home: string) => path.join(home, 'blocked');

async function proofEnvironment(home: string, local: string, provider: Provider) {
  const pids = path.join(home, 'pids');
  const blocked = blockedFile(home);
  const configPath = path.join(home, 'fixture.json');
  await writeFile(configPath, JSON.stringify({
    pids, blocked, local, bundle: pathToFileURL(bundle).href,
    identityFile: path.join(bundle, 'provider-proof-identity.cjs'),
    origins: {
      [new URL(addresses[provider]).origin]: 'model', ...(provider === 'chatgpt' ? { [identity]: 'identity' } : {}),
    },
    control: {
      models: provider === 'chatgpt' ? { service: provider, address: '', ...ACCOUNT_MODELS }
        : { service: provider, address: addresses[provider], ...(provider === 'bedrock' ? bedrockModels : {}) },
      signIn: { apiKey: provider !== 'chatgpt', sso: provider === 'chatgpt' },
      bedrock: { region: 'us-west-2', probeModel: bedrockProbe },
    },
  }));
  return {
    PATH: process.env.PATH, APPDATA: home, LOCALAPPDATA: home, PUNCHLIST_HOME: home,
    PROVIDER_PROOF_CONFIG: configPath,
    NODE_OPTIONS: '--require=' + JSON.stringify(path.resolve('tests/cli/providerProofPreload.cjs')),
  };
}

export async function providerProof(
  provider: Provider, serve: Serve,
  work: (cli: ProofCli) => Promise<void>,
) {
  const home = await mkdtemp(path.join(tmpdir(), 'provider-proof-'));
  const failures: unknown[] = [];
  let local = '';
  const server = serverFor(() => local, provider, serve, failures);
  let failure: { error: unknown } | undefined;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const bound = server.address();
    if (!bound || typeof bound === 'string') throw new Error('Expected a loopback TCP port');
    local = 'http://127.0.0.1:' + bound.port;
    const env = await proofEnvironment(home, local, provider);
    const invoke = (argv: string[], input?: string) => startCli(env, argv, input);
    const run: Run = async (argv, input) => {
      const result = await invoke(argv, input);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      return result.stdout;
    };
    await work({ run, home, invoke });
    expect(failures).toEqual([]);
    expect(
      await readFile(blockedFile(home), 'utf8').catch((error) => {
        expected(error, 'ENOENT');
        return '';
      }),
    ).toBe('');
  } catch (error) {
    failure = { error };
  }
  await cleanProviderProof(home, server, failure);
  if (failure) throw failure.error;
}

async function cleanProviderProof(home: string, server: ReturnType<typeof createServer>, failure?: { error: unknown }) {
  try {
    await stopRecordedHosts(home);
    await rm(home, { recursive: true, force: true });
  } catch (error) {
    if (!failure) throw error;
    noted(error, `cleaning up the provider proof under ${home}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
