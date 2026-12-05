// @vitest-environment node
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { build, type Plugin } from 'vite';
import type { CatalogRequest } from '../../src/app/dispatchCatalog';
import { resultValue } from '../../src/domain/result';
import type { HostConnection } from '../../src/host/connect';
import { replaceFixtureSource } from '../desktop/fixtureSource';
import {
  base, cleanFixture, fixture, fixtureConnector, instrumentHostLifecycle, processHost, processTimeout, seed,
} from '../desktop/hostLifecycleHarness';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildHost } from '../../scripts/host-build.mjs';

const canary = 'sk-test-CANARY';
const verdict = { verdict: 'yes', why: 'The answer gives the notice period.' };
const status = { name: 'SignIn', input: { status: true } };
let output: string;

// Keep the real key check and holder. Replace only the external probe and script the host's existing stand-in.
const modelFixture: Plugin = {
  name: 'host-sign-in-fixture',
  enforce: 'pre',
  transform(source, id) {
    if (id.endsWith('/src/desktop/model.ts')) {
      return `export const modelService = ({ token }) => ({ service: { async checkSignIn() {
        const candidate = await token.get();
        if (candidate !== ${JSON.stringify(canary)}) token.refused(candidate);
      } } });`;
    }
    if (id.endsWith('/src/host/hostModel.ts')) {
      // An absent key is the host's responsibility. The stand-in only refuses an incorrect active key.
      const probed = replaceFixtureSource(source, 'async checkSignIn() { await token.get(); }', `async checkSignIn() {
        const candidate = await token.get();
        if (candidate !== ${JSON.stringify(canary)}) token.refused(candidate);
      }`);
      return replaceFixtureSource(probed, "new StandInService(() => '', '')", `new StandInService(async () => {
        const key = await holder.get(0).catch(() => null);
        if (key !== null && key !== ${JSON.stringify(canary)}) throw new Error('The model refused the fixture key.');
        return ${JSON.stringify(JSON.stringify(verdict))};
      }, '')`);
    }
  },
};

beforeAll(async () => {
  mkdirSync('out', { recursive: true });
  output = mkdtempSync(path.resolve('out/host-sign-in-'));
  const plugins = [instrumentHostLifecycle(true, false), modelFixture];
  await buildHost(output, plugins);
  await build({
    configFile: false, envDir: false, logLevel: 'warn', publicDir: false, plugins,
    build: {
      outDir: output, emptyOutDir: false, target: 'node22', ssr: 'src/host/connect.ts',
      rollupOptions: { output: { entryFileNames: 'connect.mjs' } },
    },
  });
}, processTimeout);
afterAll(() => cleanFixture(output));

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
    const socket = resultValue(await connect(options.install, 'outside'));
    try {
      await run(socket, host);
    } finally {
      await socket.close();
    }
  } finally {
    await host.close();
  }
}

test('a socket sign-in serves the desktop peer until the headless host restarts', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const check = {
    name: 'CheckAnswer', input: { dealId, question: 'How much notice is required?', answer: 'Thirty days.' },
  };
  await withPeers(options, async (socket, host) => {
    const { dispatch } = socket.catalog;
    const desktop = (id: string, request: CatalogRequest) => {
      host.ipc.send('command', { id, kind: 'catalog.dispatch', value: request });
      return host.ipc.next(id);
    };
    const signedOut = action({ signedIn: false, sso: false, apiKey: true });
    expect(await dispatch(status)).toEqual(signedOut);
    expect(await desktop('status', status)).toEqual(signedOut);
    expect(await dispatch({ name: 'SignIn', input: { key: canary } }))
      .toEqual(action({ signedIn: true, sso: false, apiKey: true }));
    expect(await desktop('check', check)).toEqual(action(verdict));
    const refused = await dispatch({ name: 'SignIn', input: { key: `refused-${canary}` } });
    expect(refused).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    expect(JSON.stringify(refused).includes(canary)).toBe(false);
    expect(await dispatch(check)).toEqual(action(verdict));
  });
  await withPeers(options, async (socket) => {
    const { dispatch } = socket.catalog;
    expect(await dispatch(status)).toEqual(action({ signedIn: false, sso: false, apiKey: true }));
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
    await vi.waitFor(async () => {
      expect(await dispatch({ name: 'Model', input: { model: 'thorough' } }))
        .toMatchObject(action({ default: 'standard', using: 'thorough' }));
    });
    expect(await dispatch({ name: 'TeamFolder', input: { folder: replacement } }))
      .toMatchObject(action({ path: replacement }));
    // The reply is sent before the folder replacement starts accepting requests.
    await vi.waitFor(async () => {
      expect(await dispatch({ name: 'TeamFolder', input: {} })).toMatchObject(action({ path: replacement }));
    });
    expect(await dispatch({ name: 'Model', input: {} })).toMatchObject(action({ using: 'thorough' }));
  });
}, processTimeout);
