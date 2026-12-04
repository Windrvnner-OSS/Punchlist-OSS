// @vitest-environment node
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ActionOutcome } from '../../src/app/dispatchCatalog';
import { resultValue } from '../../src/domain/result';
import {
  buildFixture, cleanFixture, fixture, fixtureCall, fixtureConnector, processHost, processTimeout, seed,
} from './hostLifecycleHarness';

let enabled: string;
beforeAll(async () => {
  enabled = await buildFixture();
}, processTimeout);
afterAll(() => cleanFixture(enabled));

test('outside transport refuses setup actions, forged scope and a copied window receipt', async () => {
  const options = fixture();
  const { dealId, questionId } = await seed(options);
  const host = await processHost(options);
  const connect = await fixtureConnector(enabled);
  const outside = resultValue(await connect(options.install, 'outside'));
  try {
    const preview = await fixtureCall(host, 'window confirmation', { dealId, questionId }) as ActionOutcome;
    if (preview.kind !== 'confirmation') throw new Error('Expected a window receipt');
    const names = resultValue(await outside.catalog.describe()).map(({ name }) => name);
    const requests = [
      { name: 'StartInstall', input: {} },
      { name: 'SignInStatus', input: {} },
      { name: 'StartSso', input: {} },
      { name: 'UseApiKey', input: { key: 'synthetic-credential-sentinel' } },
      { name: 'SharedFolderStatus', input: {} },
      { name: 'PickSharedFolder', input: {} },
      { name: 'UseSharedFolder', input: { path: 'Shared folder' } },
      { name: 'SignInFromNotice', input: {} },
    ];
    for (const request of requests) {
      expect(names).not.toContain(request.name);
      expect(await outside.catalog.dispatch(request)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
      const forged = { ...request, scope: 'window' };
      expect(await outside.catalog.dispatch(forged)).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    }

    expect(await outside.catalog.confirm(preview.receipt, { kind: 'approve' })).toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
    expect(await fixtureCall(host, 'setup calls')).toBe(0);
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);
