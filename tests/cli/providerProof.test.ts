// @vitest-environment node
import { PROVIDER_NAMES } from '../../src/control';
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { fakeApi } from '../backend/claudeStandIn';
import { providerProof } from './providerProofHarness';
import { claudeProofServer, PDF, QUESTION } from './providerProofReplies';
import { accountProofServer } from './providerProofAccount';
import { noted } from '../../src/ports/errorNotes';
import { signInWait } from './providerDeadlines';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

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
});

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
      state: 'done', text: 'The agreement supports the answer. [^1]',
      sources: [{ doc: 'Agreement 9.pdf', loc: 'p. 1', quote: 'Agreement' }],
    },
  });
}

const claudeProviders = ['claude', 'bedrock', 'vertex'] as const;
const proofAsk = ['ask', '--message', QUESTION, '--deal', '1', '-f', PDF, '--format', 'json'];

test.each(claudeProviders)('built %s CLI returns a cited answer from a PDF', async (provider) => {
  const api = claudeProofServer(provider);
  const { seen } = api;
  await providerProof(provider, api.serve, async ({ run, home }) => {
    await run(['login'], 'fixture-key');
    await prepareDeal(run, home);
    verifyAnswer(await run(proofAsk));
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
});

type AccountProof = ReturnType<typeof accountProofServer>;

async function withAccountDeal(account: AccountProof, work: (ask: () => Promise<string>) => Promise<void>) {
  await providerProof('chatgpt', account.serve, async ({ run, home }) => {
    await account.signIn(run);
    await prepareDeal(run, home);
    // The initial credential expires in the fixture. Wait for the host to exchange it, not for a fixed delay.
    await vi.waitFor(() => {
      expect(account.grants()).toEqual(['authorization_code', 'refresh_token']);
    }, { timeout: processTimeout / 2 });
    await work(() => run(proofAsk));
  });
}

test('built ChatGPT account CLI exchanges a callback, refreshes, and reads a cited SSE reply', async () => {
  const account = accountProofServer();
  await withAccountDeal(account, async (ask) => {
    verifyAnswer(await ask());
    expect(account.refreshes()).toBe(1);
  });
  const requests = account.api.sent.filter((request) => request.path === '/v1/responses');
  expect(requests).not.toHaveLength(0);
  expect(requests.some((request) => request.auth === 'Bearer access-2')).toBe(true);
});

// Give the intentional retry sleeps a separate budget from the account lifecycle and from terminal failures.
test('built ChatGPT account CLI recovers from busy, empty and cut-off replies', async () => {
  const account = accountProofServer();
  const { attempts } = account;
  await withAccountDeal(account, async (ask) => {
    verifyAnswer(await ask());
    for (const scenario of ['busy', 'empty', 'cutoff'] as const) {
      account.inject(scenario);
      verifyAnswer(await ask());
      expect(attempts).toHaveLength(scenario === 'busy' ? 3 : 2);
      if (scenario === 'busy') {
        expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(2850);
        expect(attempts[2] - attempts[1]).toBeGreaterThanOrEqual(2850);
      }
    }
    expect(account.refreshes()).toBe(1);
  });
});

test('built ChatGPT account CLI keeps its sign-in through terminal failures and renews on 401', async () => {
  const account = accountProofServer();
  const { api, attempts } = account;
  await withAccountDeal(account, async (ask) => {
    verifyAnswer(await ask());
    for (const scenario of ['forbidden', 'disconnect', 'context'] as const) {
      account.inject(scenario);
      expect(JSON.parse(await ask()).data.state).toBe('failed');
      expect(attempts).toHaveLength(scenario === 'disconnect' ? 3 : 1);
    }
    expect(account.refreshes()).toBe(1);
    account.inject('unauthorized');
    verifyAnswer(await ask());
    expect(attempts).toHaveLength(2);
    expect(account.refreshes()).toBe(2);
  });
  const requests = api.sent.filter((request) => request.path === '/v1/responses');
  expect(requests.at(-1)).toMatchObject({ auth: 'Bearer access-3', body: { store: false, stream: true } });
  const pdf = await readFile(PDF);
  const inline = 'data:application/pdf;base64,' + pdf.toString('base64');
  expect(requests.at(-1)?.body.input).toContainEqual(expect.objectContaining({
    content: expect.arrayContaining([expect.objectContaining({ type: 'input_file', file_data: inline })]),
  }));
});

test.each(claudeProviders)('built %s CLI recovers from busy and empty replies', async (provider) => {
  const api = claudeProofServer(provider);
  await providerProof(provider, api.serve, async ({ run, home }) => {
    await run(['login'], 'fixture-key');
    await prepareDeal(run, home);
    api.inject('busy');
    verifyAnswer(await run(proofAsk));
    expect(api.attempts).toHaveLength(3);
    const [rateLimited, unavailable, recovered] = api.attempts;
    expect(unavailable.at - rateLimited.at).toBeGreaterThanOrEqual(2850);
    expect(recovered.at - unavailable.at).toBeGreaterThanOrEqual(2850);

    api.inject('empty');
    verifyAnswer(await run(proofAsk));
    expect(api.attempts).toHaveLength(2);
  });
});

test.each(claudeProviders)('built %s CLI classifies inference failures', async (provider) => {
  const api = claudeProofServer(provider);
  await providerProof(provider, api.serve, async ({ run, home, invoke }) => {
    await run(['login'], 'fixture-key');
    await prepareDeal(run, home);
    const ask = () => run(proofAsk);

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
    const pending = invoke(proofAsk);
    void pending.catch((error) => noted(error, 'a failure this test lets happen'));
    await vi.waitFor(async () => {
      const status = JSON.parse(await run(['login', '--status', '--format', 'json'])).data;
      expect(status).toMatchObject({ signedIn: false, waiting: true });
    }, signInWait);
    expect(api.attempts).toHaveLength(1);
    await run(['login'], 'replacement-key');
    const resumed = await pending;
    expect(resumed.code).toBe(0);
    expect(resumed.stderr.trimEnd().split('\n')).toEqual([
      `Waiting for ${PROVIDER_NAMES[provider]} sign-in. Run punchlist login in another terminal or press Ctrl-C.`,
    ]);
    verifyAnswer(resumed.stdout);
    expect(api.attempts).toHaveLength(2);
    const retry = api.attempts[1];
    expect(retry.auth).toBe(provider === 'vertex' ? 'replacement-key' : 'Bearer replacement-key');
  });
});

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
});
