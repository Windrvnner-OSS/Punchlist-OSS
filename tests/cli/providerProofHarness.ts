import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect } from 'vitest';
// @ts-expect-error The production CLI builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';
import { processRunning } from '../../src/backend/processIdentity';
import { noted } from '../../src/ports/errorNotes';
import { processTimeout } from '../deadlines';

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
}, processTimeout);

afterAll(async () => {
  if (bundle) await rm(bundle, { recursive: true, force: true });
}, processTimeout);

function startCli(env: NodeJS.ProcessEnv, argv: string[], input?: string) {
  const child = spawn(process.execPath, [path.join(bundle, 'punchlist.mjs'), ...argv], { env, timeout: 15_000 });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
  child.stdin.end(input === undefined ? '' : input + '\n');
  return once(child, 'close').then(([code]) => ({
    code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(),
  }));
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

/** Ask the host to end and wait until it has: it drains on SIGTERM, and the folder must not change under rm. */
async function endHost(pid: number) {
  try {
    process.kill(pid);
  } catch (error) {
    noted(error, 'the host has already stopped');
    return;
  }
  for (let waited = 0; waited < 10_000 && processRunning(pid); waited += 50) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function providerProof(
  provider: Provider, serve: Serve,
  work: (cli: ProofCli) => Promise<void>,
) {
  const home = await mkdtemp(path.join(tmpdir(), 'provider-proof-'));
  const failures: unknown[] = [];
  let local = '';
  const server = serverFor(() => local, provider, serve, failures);
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const bound = server.address();
    if (!bound || typeof bound === 'string') throw new Error('Expected a loopback TCP port');
    local = 'http://127.0.0.1:' + bound.port;
    const pids = path.join(home, 'pids');
    const blocked = path.join(home, 'blocked');
    const configPath = path.join(home, 'fixture.json');
    await writeFile(configPath, JSON.stringify({
      pids, blocked, local, bundle: pathToFileURL(bundle).href,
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
    const env = {
      PATH: process.env.PATH, APPDATA: home, LOCALAPPDATA: home, PUNCHLIST_HOME: home,
      PROVIDER_PROOF_CONFIG: configPath,
      NODE_OPTIONS: '--require=' + JSON.stringify(path.resolve('tests/cli/providerProofPreload.cjs')),
    };
    const invoke = (argv: string[], input?: string) => startCli(env, argv, input);
    const run: Run = async (argv, input) => {
      const result = await invoke(argv, input);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      return result.stdout;
    };
    await work({ run, home, invoke });
    expect(failures).toEqual([]);
    expect(
      await readFile(blocked, 'utf8').catch((error) => {
        noted(error, 'reading a file a test checks');
        return '';
      }),
    ).toBe('');
  } finally {
    const pids = await readFile(path.join(home, 'pids'), 'utf8').catch((error) => {
      noted(error, 'reading a file a test checks');
      return '';
    });
    for (const pid of pids.trim().split(/\s+/).filter(Boolean)) {
      await endHost(Number(pid));
    }
    server.closeAllConnections();
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}
