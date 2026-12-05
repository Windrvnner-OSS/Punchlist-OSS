// @vitest-environment node
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ActionOutcome, CatalogRequest } from '../../src/app/dispatchCatalog';
import { tokenHolder } from '../../src/backend/signInToken';
import { ok, resultValue } from '../../src/domain/result';
import { createCatalogPeer } from '../../src/host/catalogPeer';
import { hostSignIn } from '../../src/host/hostSignIn';
import { hostServices } from '../../src/host/runtime';
import { withCatalogHost } from './dispatchCatalogFixture';
import {
  buildFixture, cleanFixture, fixture, fixtureCall, fixtureConnector, processHost, processTimeout, seed,
} from './hostLifecycleHarness';

let enabled: string;
beforeAll(async () => {
  enabled = await buildFixture(true, false);
}, processTimeout);
afterAll(() => cleanFixture(enabled));

type Dispatch = (request: CatalogRequest) => Promise<unknown>;
const key = 'sk-test-CANARY';

async function expectPublicSignIn(description: unknown, dispatch: Dispatch) {
  expect(description).toContainEqual(expect.objectContaining({ name: 'SignIn' }));
  expect(await dispatch({ name: 'SignIn', input: { status: true } })).toEqual({
    ok: true, value: { kind: 'action', data: { signedIn: false, sso: false, apiKey: true } },
  });
  expect(await dispatch({ name: 'SignIn', input: { key: { value: key } } })).toEqual({
    ok: false, error: { kind: 'invalid', message: 'The key must be a string.' },
  });
}

async function expectPublicTeamFolder(description: unknown, dispatch: Dispatch, path: string) {
  expect(description).toContainEqual(expect.objectContaining({ name: 'TeamFolder' }));
  expect(await dispatch({ name: 'TeamFolder', input: {} })).toMatchObject({
    ok: true, value: { kind: 'action', data: { path } },
  });
}

async function expectLocalSetupHidden(description: unknown, dispatch: Dispatch) {
  const requests = [
    { name: 'StartInstall', input: {} },
    { name: 'SignInStatus', input: {} },
    { name: 'StartSso', input: {} },
    { name: 'UseApiKey', input: { key } },
    { name: 'SharedFolderStatus', input: {} },
    { name: 'PickSharedFolder', input: {} },
    { name: 'UseSharedFolder', input: { path: 'Shared folder' } },
    { name: 'SignInFromNotice', input: {} },
  ];
  for (const request of requests) {
    expect(description).not.toContainEqual(expect.objectContaining({ name: request.name }));
    expect(await dispatch(request)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    const forged = { ...request, scope: 'window' };
    expect(await dispatch(forged)).toMatchObject({ ok: false, error: { kind: 'invalid' } });
  }
}

test('the outside catalog peer exposes sign-in and the team folder without granting setup scope', async () => {
  const signin = hostSignIn({ holder: tokenHolder({ waitMs: 0 }), validate: async () => ok(undefined) });
  await withCatalogHost(async (host, { folder }) => {
    const runtime = host.active()!;
    const peer = createCatalogPeer('outside', runtime.retired);
    const description = resultValue<unknown>(await peer(runtime, { method: 'catalog.describe', payload: null }));
    const dispatch: Dispatch = (payload) => peer(runtime, { method: 'catalog.dispatch', payload });
    await expectPublicSignIn(description, dispatch);
    await expectPublicTeamFolder(description, dispatch, folder);
    await expectLocalSetupHidden(description, dispatch);
  }, undefined, (backend) => ({ ...hostServices(backend), signin }));
});

test('outside transport exposes public settings but refuses local setup and a copied window receipt', async () => {
  const options = fixture();
  const { dealId, questionId } = await seed(options);
  const host = await processHost(options);
  const connect = await fixtureConnector(enabled);
  const outside = resultValue(await connect(options.install, 'outside'));
  try {
    const description = resultValue(await outside.catalog.describe());
    await expectPublicSignIn(description, outside.catalog.dispatch);
    await expectPublicTeamFolder(description, outside.catalog.dispatch, options.folder);
    // a signed-out host is read-only, so the window confirmation below needs a sign-in first
    resultValue(await outside.catalog.dispatch({ name: 'SignIn', input: { key: 'good-key' } }));
    await host.command('advance', 2000);
    const preview = await fixtureCall(host, 'window confirmation', { dealId, questionId }) as ActionOutcome;
    if (preview.kind !== 'confirmation') throw new Error('Expected a window receipt');
    await expectLocalSetupHidden(description, outside.catalog.dispatch);
    expect(await outside.catalog.confirm(preview.receipt, { kind: 'approve' })).toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
    expect(await fixtureCall(host, 'setup calls')).toBe(0);
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);
