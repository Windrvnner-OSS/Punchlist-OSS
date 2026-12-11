// @vitest-environment node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { processTimeout, waitedTestTimeout } from '../deadlines';
import { fakeApi } from '../backend/claudeStandIn';
import { providerProof } from './providerProofHarness';
import { claudeProofServer, PDF, QUESTION } from './providerProofReplies';
import { accountProofServer } from './providerProofAccount';
import { noted } from '../../src/ports/errorNotes';

test('built Claude CLI signs in through Models with the API key and version', async () => {
  const api = fakeApi();
  const seen: Request[] = [];
  await providerProof('claude', async (request) => {
    seen.push(request.clone());
    return api.fetch(request);
  }, async ({ run }) => {
    await run(['login'], 'fixture-key');
  });
  expect(seen).toHaveLength(1);
  expect(new URL(seen[0].url).pathname).toBe('/v1/models');
  expect(seen[0].headers.get('authorization')).toBe('Bearer fixture-key');
  expect(seen[0].headers.get('anthropic-version')).toBe('2026-10-21');
}, processTimeout);

async function prepareDeal(run: (argv: string[]) => Promise<string>, home: string) {
  await mkdir(path.join(home, 'team'));
  await writeFile(path.join(home, 'team', 'changes-fixture.jsonl'), '');
  await run(['team', '--folder', path.join(home, 'team')]);
  await run(['add', 'deals', '--name', 'Wire proof']);
}

function verifyAnswer(answer: string) {
  expect(JSON.parse(answer)).toMatchObject({
    ok: true,
    data: {
      state: 'done', text: 'The agreement supports the answer [^1].',
      sources: [{ doc: 'Agreement 9.pdf', loc: 'p. 1', quote: 'Agreement' }],
    },
  });
}

const claudeProviders = ['claude', 'bedrock', 'vertex'] as const;

test.each(claudeProviders)('built %s CLI returns a cited answer from a PDF', async (provider) => {
  const api = claudeProofServer(provider);
  const { seen } = api;
  await providerProof(provider, api.serve, async ({ run, home }) => {
    await run(['login'], 'fixture-key');
    await prepareDeal(run, home);
    verifyAnswer(await run(['ask', '--message', QUESTION, '--deal', '1', '-f', PDF, '--format', 'json']));
  });
  const pdf = await readFile(PDF);
  const paths = seen.map((request) => new URL(request.url).pathname);
  if (provider === 'claude') {
    expect(paths).toContain('/v1/files');
    expect(paths).toContain('/v1/messages');
    const upload = seen.find((request) => request.method === 'POST' && request.url.endsWith('/v1/files'));
    const file = (await upload!.formData()).get('file') as File;
    expect(Buffer.from(await file.arrayBuffer())).toEqual(pdf);
    const [fileId] = api.files.keys();
    expect(fileId).toBeDefined();
    expect(api.sent).toContainEqual(expect.objectContaining({
      messages: expect.arrayContaining([expect.objectContaining({
        content: expect.arrayContaining([expect.objectContaining({
          type: 'document', source: { type: 'file', file_id: fileId },
        })]),
      })]),
    }));
    return;
  }
  const version = provider === 'bedrock' ? 'bedrock-2023-05-31' : 'vertex-2023-10-16';
  const probe = seen[0];
  const body = await probe.json();
  if (provider === 'bedrock') {
    expect(paths[0]).toBe('/model/anthropic.claude-3-5-haiku-20241022-v1%3A0/count-tokens');
    expect(probe.headers.get('authorization')).toBe('Bearer fixture-key');
    expect(JSON.parse(Buffer.from(body.input.invokeModel.body, 'base64').toString())).toMatchObject({
      anthropic_version: version, max_tokens: 1, messages: [{ role: 'user', content: 'Hello' }],
    });
    expect(paths).toContain('/model/us.anthropic.claude-haiku-4-5-20251001-v1%3A0/invoke');
  } else {
    const models = '/v1/projects/fixture/locations/global/publishers/anthropic/models';
    expect(new URL(probe.url).origin).toBe('https://aiplatform.googleapis.com');
    expect(paths[0]).toBe(models + '/count-tokens:rawPredict');
    expect(probe.headers.get('x-goog-api-key')).toBe('fixture-key');
    expect(body).toEqual({ model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hello' }] });
    expect(paths).toContain(models + '/claude-haiku-5-5:rawPredict');
  }
  const inference = api.sent.find((request) => JSON.stringify(request).includes(pdf.toString('base64')));
  expect(inference).toMatchObject({ anthropic_version: version });
  expect(inference).not.toHaveProperty('model');
  expect(JSON.stringify(inference)).toContain('"media_type":"application/pdf"');
}, processTimeout);

const chatScenarios = [
  'success', 'busy', 'empty', 'cutoff', 'forbidden', 'disconnect', 'context', 'unauthorized',
] as const;
type ChatScenario = typeof chatScenarios[number];

function verifyChatRetry(scenario: Exclude<ChatScenario, 'success'>, result: string, attempts: number[]) {
  const recovers = scenario === 'busy' || scenario === 'empty' || scenario === 'cutoff' || scenario === 'unauthorized';
  if (recovers) verifyAnswer(result);
  else expect(JSON.parse(result).data.state).toBe('failed');
  const count = scenario === 'busy' || scenario === 'disconnect' ? 3 : recovers ? 2 : 1;
  expect(attempts).toHaveLength(count);
  if (scenario === 'busy') {
    expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(2850);
    expect(attempts[2] - attempts[1]).toBeGreaterThanOrEqual(2850);
  }
}

async function verifyChatRequests(account: ReturnType<typeof accountProofServer>, scenario: ChatScenario) {
  const requests = account.api.sent.filter((request) => request.path === '/v1/responses');
  expect(requests).not.toHaveLength(0);
  if (scenario === 'success') expect(requests.some((request) => request.auth === 'Bearer access-2')).toBe(true);
  const auth = scenario === 'unauthorized' ? 'Bearer access-3' : 'Bearer access-2';
  expect(requests.at(-1)).toMatchObject({ auth, body: { store: false, stream: true } });
  const pdf = await readFile(PDF);
  const inline = 'data:application/pdf;base64,' + pdf.toString('base64');
  expect(requests.at(-1)?.body.input).toContainEqual(expect.objectContaining({
    content: expect.arrayContaining([expect.objectContaining({ type: 'input_file', file_data: inline })]),
  }));
}

test.each(chatScenarios)('built ChatGPT account CLI handles %s', async (scenario) => {
  const started = performance.now();
  const account = accountProofServer();
  await providerProof('chatgpt', account.serve, async ({ run, home }) => {
    await account.signIn(run);
    await prepareDeal(run, home);
    await expect.poll(account.grants, { timeout: processTimeout }).toEqual(['authorization_code', 'refresh_token']);
    if (scenario !== 'success') account.inject(scenario);
    const result = await run(['ask', '--message', QUESTION, '--deal', '1', '-f', PDF, '--format', 'json']);
    await expect.poll(account.grants, { timeout: processTimeout }).toEqual([
      'authorization_code', 'refresh_token', ...(scenario === 'unauthorized' ? ['refresh_token'] : []),
    ]);
    if (scenario === 'success') verifyAnswer(result);
    else verifyChatRetry(scenario, result, account.attempts);
    expect(account.refreshes()).toBe(scenario === 'unauthorized' ? 2 : 1);
  });
  if (scenario === 'success' || scenario === 'unauthorized') await verifyChatRequests(account, scenario);
  expect(performance.now() - started).toBeLessThan(processTimeout);
}, waitedTestTimeout);

test.each(claudeProviders)('built %s CLI classifies inference failures', async (provider) => {
  const api = claudeProofServer(provider);
  await providerProof(provider, api.serve, async ({ run, home, invoke }) => {
    await run(['login'], 'fixture-key');
    await prepareDeal(run, home);
    const args = ['ask', '--message', QUESTION, '--deal', '1', '-f', PDF, '--format', 'json'];
    const ask = () => run(args);
    api.inject('busy');
    verifyAnswer(await ask());
    expect(api.attempts).toHaveLength(3);
    const [rateLimited, unavailable, recovered] = api.attempts;
    expect(unavailable.at - rateLimited.at).toBeGreaterThanOrEqual(2850);
    expect(recovered.at - unavailable.at).toBeGreaterThanOrEqual(2850);

    api.inject('empty');
    verifyAnswer(await ask());
    expect(api.attempts).toHaveLength(2);

    for (const fault of ['forbidden', 'disconnect', 'context'] as const) {
      api.inject(fault);
      expect(JSON.parse(await ask()).data.state).toBe('failed');
      expect(api.attempts).toHaveLength(fault === 'disconnect' ? 3 : 1);
      expect(JSON.parse(await run(['login', '--status', '--format', 'json'])).data.signedIn).toBe(true);
    }

    api.inject('cutoff');
    const cutoff = JSON.parse(await ask());
    expect(cutoff.data.state).toBe('done');
    expect(api.attempts).toHaveLength(2);

    api.inject('unauthorized');
    const pending = invoke(args);
    void pending.catch((error) => noted(error, 'a failure this test lets happen'));
    await vi.waitFor(async () => {
      const status = JSON.parse(await run(['login', '--status', '--format', 'json'])).data;
      expect(status).toMatchObject({ signedIn: false, waiting: true });
    }, { timeout: processTimeout, interval: 250 });
    expect(api.attempts).toHaveLength(1);
    await run(['login'], 'replacement-key');
    const resumed = await pending;
    expect(resumed.code).toBe(0);
    expect(resumed.stderr.trimEnd().split('\n')).toEqual([
      'Waiting for Intelligence sign-in. Run punchlist login in another terminal or press Ctrl-C.',
    ]);
    verifyAnswer(resumed.stdout);
    expect(api.attempts).toHaveLength(2);
    const retry = api.attempts[1];
    expect(retry.auth).toBe(provider === 'vertex' ? 'replacement-key' : 'Bearer replacement-key');
  });
}, waitedTestTimeout);

test('the provider harness does not follow a redirect even to another loopback path', async () => {
  const requests: string[] = [];
  await providerProof('claude', async (request) => {
    const { pathname } = new URL(request.url);
    requests.push(pathname);
    return new Response(null, { status: 302, headers: { location: '/model/redirect-canary' } });
  }, async ({ invoke }) => {
    expect((await invoke(['login'], 'fixture-key')).code).toBe(1);
  });
  expect(requests.length).toBeGreaterThan(0);
  expect(new Set(requests)).toEqual(new Set(['/v1/models']));
}, processTimeout);
