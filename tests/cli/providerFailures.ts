import { expect, vi } from 'vitest';
import type { providerHarness } from './providerHarness';
import { noted } from '../../src/ports/errorNotes';

type Cli = Awaited<ReturnType<typeof providerHarness>>;
type Provider = 'north' | 'openai' | 'gateway' | 'azure';
type Fault = { status?: number; code?: string; seconds?: number; milliseconds?: number; drop?: boolean };
export const recovered = 'Received the answer. [^absent]';
export const goodReply = JSON.stringify({
  text: [[{ sentence: 'Received the answer.', absent: true }]], sources: [],
});
// Use different budgets to prove which control values each connector actually reads.
// A request reaches the service after its upload and checks; a slow runner needs longer than waitFor's one second.
const signInWait = { timeout: 30_000, interval: 250 };
export const retrySettings = { busyTries: 2, dropTries: 1 };

export interface FaultScript {
  chat(fault: Fault): void;
  probe(fault: Fault): void;
  nextReply(reply: 'empty' | 'cutoff'): void;
  chatAttempts(): { at: number; key?: string; body?: string }[];
  probeAttempts(): unknown[];
}

async function refused(cli: Cli, script: FaultScript, status: number, provider: Provider) {
  const before = script.chatAttempts().length;
  const question = `Question for status ${status}`;
  const currentKey = status === 401 ? 'good-token' : 'replacement-token';
  const auth = (key: string) => provider === 'azure' ? key : `Bearer ${key}`;
  const signInAgain = status === 401;
  script.chat({ status });
  const pending = cli.ok(['ask', '--message', question]);
  void pending.catch((error) => noted(error, 'a failure this test lets happen'));
  if (signInAgain) {
    await vi.waitFor(async () => {
      expect(await cli.ok(['login', '--status'])).toMatchObject({ signedIn: false, waiting: true });
    }, signInWait);
    expect(script.chatAttempts()).toHaveLength(before + 1);
    await cli.ok(['login'], 'replacement-token\n');
    const result = await pending;
    expect(result).toMatchObject({ state: 'done', text: recovered });
    expect(await cli.saved(result.messageId)).toMatchObject({ state: 'done' });
    const attempts = script.chatAttempts().slice(before);
    expect(attempts).toHaveLength(2);
    expect(attempts[1].key).toBe(auth('replacement-token'));
    expect(attempts[0].body).toContain(question);
    expect(attempts[1].body).toBe(attempts[0].body);
  } else {
    const failed = await pending;
    expect(failed.state).toBe('failed');
    expect(await cli.saved(failed.messageId)).toMatchObject({ state: 'failed' });
    expect(script.chatAttempts()).toHaveLength(before + 1);
    expect(await cli.ok(['login', '--status'])).toMatchObject({ signedIn: true, waiting: false });
  }
  expect(script.chatAttempts()[before].key).toBe(auth(currentKey));
}

async function interruptedSignInWait(cli: Cli, script: FaultScript) {
  const controller = new AbortController();
  script.chat({ status: 401 });
  const pending = cli.invoke(['ask', '--message', 'Interrupt this credential wait'], undefined, controller.signal);
  const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  try {
    await vi.waitFor(async () => {
      expect(await cli.ok(['login', '--status'])).toMatchObject({ signedIn: false, waiting: true });
    }, signInWait);
  } finally {
    controller.abort();
    await cancelled;
  }
  await vi.waitFor(async () => {
    expect(await cli.ok(['login', '--status'])).toMatchObject({ signedIn: false, waiting: false });
  }, signInWait);
}

async function busyRetries(cli: Cli, script: FaultScript, provider: Provider, tries: number) {
  for (const status of [429, 503]) {
    const before = script.chatAttempts().length;
    const azureThrottle = provider === 'azure' && status === 429;
    const delays = Array.from({ length: tries - 1 }, (_, index) => azureThrottle ? 1500 + 1000 * index : 3000);
    for (const delay of delays) {
      script.chat(azureThrottle ? { status, milliseconds: delay } : { status, seconds: delay / 1000 });
    }
    const reply = await cli.ok(['ask', '--message', `Question for busy status ${status}`]);
    expect(reply).toMatchObject({ state: 'done', text: recovered });
    const attempts = script.chatAttempts().slice(before);
    expect(attempts).toHaveLength(tries);
    for (const [index, delay] of delays.entries()) {
      expect(attempts[index + 1].at - attempts[index].at).toBeGreaterThanOrEqual(delay - 50);
    }
  }
  const before = script.chatAttempts().length;
  for (let attempt = 0; attempt < tries; attempt++) script.chat({ status: 503, seconds: 0 });
  const exhausted = await cli.ok(['ask', '--message', 'Question during sustained overload']);
  expect(exhausted.state).toBe('failed');
  expect(script.chatAttempts()).toHaveLength(before + tries);
}

async function modelReplyFailures(cli: Cli, script: FaultScript) {
  for (const problem of ['empty', 'cutoff'] as const) {
    const before = script.chatAttempts().length;
    const retries = problem === 'empty' ? 2 : 1;
    for (let attempt = 0; attempt < retries; attempt++) script.nextReply(problem);
    const reply = await cli.ok(['ask', '--message', `Question for ${problem}`]);
    expect(reply).toMatchObject({ state: 'done', text: recovered });
    expect(script.chatAttempts()).toHaveLength(before + 1 + retries);
  }

  for (const problem of ['empty', 'cutoff'] as const) {
    const before = script.chatAttempts().length;
    const tries = problem === 'empty' ? 3 : 2;
    for (let attempt = 0; attempt < tries; attempt++) script.nextReply(problem);
    const reply = await cli.ok(['ask', '--message', `Question whose reply stays ${problem}`]);
    expect(reply.state).toBe('failed');
    expect(await cli.saved(reply.messageId)).toMatchObject({ state: 'failed' });
    expect(script.chatAttempts()).toHaveLength(before + tries);
  }

  const previous = await cli.ok(['ask', '--message', 'Start a conversation to carry forward']);
  expect(previous.state).toBe('done');
  expect(await cli.saved(previous.messageId)).toMatchObject({ thread: { id: expect.any(String) } });
  let before = script.chatAttempts().length;
  script.chat({ status: 400, code: 'context_length_exceeded' });
  const carried = await cli.ok(['ask', '--continue', '--message', 'Question in an overfull conversation']);
  expect(carried).toMatchObject({ state: 'done', text: recovered });
  expect(script.chatAttempts()).toHaveLength(before + 2);

  before = script.chatAttempts().length;
  script.chat({ status: 400, code: 'context_length_exceeded' });
  const fresh = await cli.ok(['ask', '--message', 'Question that exceeds the context window']);
  expect(fresh.state).toBe('failed');
  expect(script.chatAttempts()).toHaveLength(before + 1);
}

async function connectionDrops(cli: Cli, script: FaultScript, tries: number) {
  const probe = script.probeAttempts().length;
  for (let attempt = 0; attempt < tries; attempt++) script.probe({ drop: true });
  const failedLogin = await cli.invoke(['login'], 'replacement-token\n');
  expect(failedLogin.code).toBe(1);
  expect(script.probeAttempts()).toHaveLength(probe + tries);
  expect(await cli.ok(['login', '--status'])).toMatchObject({ signedIn: true });

  const socket = script.chatAttempts().length;
  script.chat({ drop: true });
  const dropped = await cli.ok(['ask', '--message', 'Question whose submitted POST disconnected']);
  expect(dropped).toMatchObject({ state: 'done', text: recovered });
  const attempts = script.chatAttempts().slice(socket);
  expect(attempts).toHaveLength(2);
  expect(attempts[1].body).toBe(attempts[0].body);
}

export async function runProviderFailures(cli: Cli, script: FaultScript, provider: Provider) {
  const dropTries = provider === 'north' ? retrySettings.dropTries : 2;
  const busyTries = provider === 'north' ? retrySettings.busyTries : 3;
  for (let attempt = 0; attempt < dropTries; attempt++) script.probe({ drop: true });
  await cli.setup('good-token');
  // North also calls the same identity route to load the signed-in profile after probing the credential.
  expect(script.probeAttempts().length).toBe(dropTries + (provider === 'north' ? 2 : 1));
  await busyRetries(cli, script, provider, busyTries);
  await modelReplyFailures(cli, script);
  await connectionDrops(cli, script, dropTries + 1);
  await refused(cli, script, 401, provider);
  await refused(cli, script, 403, provider);
  if (provider === 'openai') await interruptedSignInWait(cli, script);
}
