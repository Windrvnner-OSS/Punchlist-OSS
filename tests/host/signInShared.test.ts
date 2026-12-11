// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { Plugin } from 'vite';
import { resultValue } from '../../src/domain/result';
import type { HostConnection } from '../../src/host/connect';
import { buildHostFixture } from './buildHostFixture';
import { replaceFixtureSource } from './fixtureSource';
import {
  base, cleanFixture, fixture, fixtureConnector, instrumentHostLifecycle, processHost, processTimeout, seed,
  processWait,
  registerLifecycleHostCleanup,
} from './hostLifecycleHarness';

const canary = 'sk-test-CANARY';
const verdict = { verdict: 'yes', why: 'The answer gives the notice period.' };
const status = { name: 'SignIn', input: { status: true } };
let output: string;

// Keep the real key check and holder. Replace only the external probe and script the host's existing stand-in.
function refuseDuringCheck(source: string) {
  return replaceFixtureSource(source, '    await holder.get();\n    return complete(...args);', `
    const key = await holder.get();
    if (args[0].prompt.includes('Refuse during this check') && key === ${JSON.stringify(canary)}) {
      holder.refused(key);
      await holder.get();
    }
    return complete(...args);
  `);
}

const modelFixture: Plugin = {
  name: 'host-sign-in-fixture',
  enforce: 'pre',
  transform(source, id) {
    if (id.endsWith('/src/backend/model.ts')) {
      return `export const modelService = ({ token }) => ({ service: { async checkSignIn() {
        const candidate = await token.get();
        if (![${JSON.stringify(canary)}, "replacement-key"].includes(candidate)) token.refused(candidate);
      } } });`;
    }
    if (id.endsWith('/src/host/hostModel.ts')) {
      // An absent key is the host's responsibility. The stand-in only refuses an incorrect active key.
      const probed = replaceFixtureSource(source, 'async checkSignIn() { await token.get(); }', `async checkSignIn() {
        const candidate = await token.get();
        if (![${JSON.stringify(canary)}, "replacement-key"].includes(candidate)) token.refused(candidate);
      }`);
      const scripted = refuseDuringCheck(probed);
      return replaceFixtureSource(scripted, "new StandInService(() => '', '')", `new StandInService(async () => {
        const key = await holder.get(0).catch(() => null);
        if (key !== null && ![${JSON.stringify(canary)}, "replacement-key"].includes(key)) {
          throw new Error('The model refused the fixture key.');
        }
        return ${JSON.stringify(JSON.stringify(verdict))};
      }, '')`);
    }
  },
};

beforeAll(async () => {
  mkdirSync('out', { recursive: true });
  output = mkdtempSync(path.resolve('out/host-sign-in-'));
  await buildHostFixture(output, [instrumentHostLifecycle(true, false), modelFixture]);
}, processTimeout);
afterAll(() => cleanFixture(output), processTimeout);

function action(data: unknown) {
  return { ok: true, value: { kind: 'action', data } };
}

async function withPeers(
  options: ReturnType<typeof fixture>,
  run: (socket: HostConnection, host: Awaited<ReturnType<typeof processHost>>) => Promise<void>,
) {
  const host = await processHost(options, base, {}, undefined, output);
  try {
    const connect = await fixtureConnector(output);
    const socket = resultValue(await connect(options.install));
    try {
      await run(socket, host);
    } finally {
      await socket.close();
    }
  } finally {
    await host.close();
  }
}

test('a socket sign-in serves a second outside client until the host restarts', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const check = {
    name: 'CheckAnswer', input: { dealId, question: 'How much notice is required?', answer: 'Thirty days.' },
  };
  await withPeers(options, async (socket) => {
    const { dispatch } = socket.catalog;
    const connect = await fixtureConnector(output);
    const peer = resultValue(await connect(options.install));
    try {
      const signedOut = action({ signedIn: false, waiting: false, sso: false, apiKey: true });
      expect(await dispatch(status)).toEqual(signedOut);
      expect(await peer.catalog.dispatch(status)).toEqual(signedOut);
      expect(await dispatch({ name: 'SignIn', input: { key: canary } }))
        .toEqual(action({ signedIn: true, waiting: false, sso: false, apiKey: true }));
      expect(await peer.catalog.dispatch(check)).toEqual(action(verdict));
      const refused = await dispatch({ name: 'SignIn', input: { key: `refused-${canary}` } });
      expect(refused).toMatchObject({ ok: false, error: { kind: 'invalid' } });
      expect(JSON.stringify(refused).includes(canary)).toBe(false);
      expect(await dispatch(check)).toEqual(action(verdict));
    } finally {
      await peer.close();
    }
  });
  await withPeers(options, async (socket) => {
    const { dispatch } = socket.catalog;
    expect(await dispatch(status)).toEqual(action({ signedIn: false, waiting: false, sso: false, apiKey: true }));
    expect(await dispatch(check)).toMatchObject({
      ok: false, error: { kind: 'unreachable', message: expect.stringMatching(/sign in/i) },
    });
  });
}, processTimeout);

test('the socket sets the model and switches to another Punchlist folder', async () => {
  const options = fixture();
  const replacement = path.join(options.home, 'replacement');
  mkdirSync(replacement);
  writeFileSync(path.join(replacement, 'changes-fixture-_-0001.jsonl'), '');
  await withPeers(options, async (socket, host) => {
    const { dispatch } = socket.catalog;
    await dispatch({ name: 'SignIn', input: { key: canary } });
    // the host looks at the sign-in every 2 seconds, on its own clock, and then the models come in
    await host.command('advance', 2000);
    // the host is another process: its state is readable only through the socket, so poll until the models arrive
    await vi.waitFor(async () => {
      expect(await dispatch({ name: 'Model', input: { model: 'thorough' } }))
        .toMatchObject(action({ default: 'standard', using: 'thorough' }));
    }, processWait);
    expect(await dispatch({ name: 'TeamFolder', input: { folder: replacement } }))
      .toMatchObject(action({ path: replacement }));
    // The reply is sent before the folder replacement starts accepting requests.
    // another process again: the folder replacement is visible only through the socket
    await vi.waitFor(async () => {
      expect(await dispatch({ name: 'TeamFolder', input: {} })).toMatchObject(action({ path: replacement }));
    }, processWait);
    expect(await dispatch({ name: 'Model', input: {} })).toMatchObject(action({ using: 'thorough' }));
  });
}, processTimeout);

test.each(['login', 'disconnect', 'shutdown'] as const)('a refused socket request waits until %s', async (end) => {
  const options = fixture();
  const { dealId } = await seed(options);
  await withPeers(options, async (socket, host) => {
    const connect = await fixtureConnector(output);
    const caller = resultValue(await connect(options.install));
    const { dispatch } = socket.catalog;
    const check = {
      name: 'CheckAnswer', input: { dealId, question: 'Refuse during this check', answer: 'Thirty days.' },
    };
    try {
      expect(await dispatch({ name: 'SignIn', input: { key: canary } })).toMatchObject({ ok: true });
      const pending = caller.catalog.dispatch(check);
      // the host's wait state is readable only through the socket
      await vi.waitFor(async () => {
        expect(await dispatch(status)).toMatchObject(action({ signedIn: false, waiting: true }));
      }, processWait);
      expect(await dispatch(check)).toMatchObject({ ok: false, error: { kind: 'unreachable' } });

      if (end === 'login') {
        expect(await dispatch({ name: 'SignIn', input: { key: 'replacement-key' } })).toMatchObject({ ok: true });
        expect(await pending).toEqual(action(verdict));
      } else if (end === 'disconnect') {
        await caller.close();
        expect(await pending).toMatchObject({ ok: false });
      } else {
        await host.command('close');
        await host.eof;
        expect(await pending).toMatchObject({ ok: false });
        return;
      }
      // the host's wait state is readable only through the socket
      await vi.waitFor(async () => {
        expect(await dispatch(status)).toMatchObject(action({ waiting: false }));
      }, processWait);
    } finally {
      await caller.close();
    }
  });
}, processTimeout);

registerLifecycleHostCleanup();
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
