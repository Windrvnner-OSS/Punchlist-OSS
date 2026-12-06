// @vitest-environment node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from 'vitest';
import { fakeApi } from '../backend/claudeStandIn';
import { providerProof } from './providerProofHarness';
import { claudeProofServer, PDF, QUESTION } from './providerProofReplies';
import { accountProofServer } from './providerProofAccount';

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
}, 30_000);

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
      state: 'done', text: 'The agreement supports the answer [1].',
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
}, 30_000);

test('built ChatGPT account CLI exchanges a callback, refreshes, and reads a cited SSE reply', async () => {
  const account = accountProofServer();
  const { api, attempts } = account;
  await providerProof('chatgpt', account.serve, async ({ run, home }) => {
    await account.signIn(run);
    await prepareDeal(run, home);
    await expect.poll(account.grants).toEqual(['authorization_code', 'refresh_token']);
    const ask = () => run(['ask', '--message', QUESTION, '--deal', '1', '-f', PDF, '--format', 'json']);
    verifyAnswer(await ask());
    for (const scenario of ['busy', 'empty', 'cutoff', 'forbidden', 'disconnect', 'context'] as const) {
      account.inject(scenario);
      const result = await ask();
      if (scenario === 'busy' || scenario === 'empty' || scenario === 'cutoff') {
        verifyAnswer(result);
        expect(attempts).toHaveLength(scenario === 'busy' ? 3 : 2);
        if (scenario === 'busy') {
          expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(2850);
          expect(attempts[2] - attempts[1]).toBeGreaterThanOrEqual(2850);
        }
      } else {
        expect(JSON.parse(result).data.state).toBe('failed');
        expect(attempts).toHaveLength(scenario === 'disconnect' ? 3 : 1);
      }
    }
    expect(account.refreshes()).toBe(1);
    account.inject('unauthorized');
    const refused = JSON.parse(await ask());
    expect(refused.data.state).toBe('failed');
    expect(attempts).toHaveLength(1);
    await expect.poll(account.refreshes).toBe(2);
    account.inject();
    const chat = String(refused.data.chat.number);
    verifyAnswer(await run(['ask', '--retry', '-s', chat, '--deal', '1', '--format', 'json']));
  });
  const requests = api.sent.filter((request) => request.path === '/v1/responses');
  expect(requests).not.toHaveLength(0);
  expect(requests.some((request) => request.auth === 'Bearer access-2')).toBe(true);
  expect(requests.at(-1)).toMatchObject({ auth: 'Bearer access-3', body: { store: false, stream: true } });
  const pdf = await readFile(PDF);
  const inline = 'data:application/pdf;base64,' + pdf.toString('base64');
  expect(requests.at(-1)?.body.input).toContainEqual(expect.objectContaining({
    content: expect.arrayContaining([expect.objectContaining({ type: 'input_file', file_data: inline })]),
  }));
}, 30_000);

test.each(claudeProviders)('built %s CLI classifies inference failures', async (provider) => {
  const api = claudeProofServer(provider);
  await providerProof(provider, api.serve, async ({ run, invoke, home }) => {
    await run(['login'], 'fixture-key');
    await prepareDeal(run, home);
    const ask = () => run(['ask', '--message', QUESTION, '--deal', '1', '-f', PDF, '--format', 'json']);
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
    const refused = await invoke(['ask', '--message', QUESTION, '--deal', '1', '-f', PDF, '--format', 'json']);
    expect(api.attempts).toHaveLength(1);
    expect(JSON.parse(await run(['login', '--status', '--format', 'json'])).data.signedIn).toBe(false);
    const { data } = JSON.parse(refused.stdout);
    expect(data?.chat?.number, refused.stdout + refused.stderr).toEqual(expect.any(Number));
    const chat = data.chat.number;
    await run(['login'], 'replacement-key');
    const sent = api.seen.length;
    api.inject();
    verifyAnswer(await run(['ask', '--retry', '-s', String(chat), '--deal', '1', '--format', 'json']));
    const retried = api.seen.slice(sent).filter((request) => /messages|invoke|rawPredict/.test(request.url));
    const asks = [];
    for (const request of retried) {
      if ((await request.text()).includes(QUESTION)) asks.push(request);
    }
    expect(asks).toHaveLength(1);
    const [request] = asks;
    const header = provider === 'vertex' ? 'x-goog-api-key' : 'authorization';
    expect(request.headers.get(header)).toBe(provider === 'vertex' ? 'replacement-key' : 'Bearer replacement-key');
  });
}, 60_000);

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
}, 30_000);
