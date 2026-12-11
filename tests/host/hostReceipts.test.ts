// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { resultValue } from '../../src/domain/result';
import {
  buildFixture, cleanFixture, fixture, fixtureConnector, processHost, processTimeout, seed,
  registerLifecycleHostCleanup,
} from './hostLifecycleHarness';

let enabled: string;

beforeAll(async () => {
  enabled = await buildFixture();
}, processTimeout);
afterAll(() => cleanFixture(enabled), processTimeout);

test('a receipt outlives the connection that was given it, for the next run of the program', async () => {
  const options = fixture();
  const input = await seed(options);
  const host = await processHost(options);
  const connect = await fixtureConnector(enabled);
  const first = resultValue(await connect(options.install));
  const request = { name: 'DeleteQuestion', input: { dealId: input.dealId, questionId: input.questionId } };
  const preview = resultValue(await first.catalog.dispatch(request));
  if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
  await first.close();
  const second = resultValue(await connect(options.install));
  try {
    expect(resultValue(await second.catalog.confirm(preview.receipt, { kind: 'approve' }))).toMatchObject({
      kind: 'command',
    });
    expect(await second.catalog.confirm(preview.receipt, { kind: 'approve' })).toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
  } finally {
    await second.close();
    await host.close();
  }
}, processTimeout);

registerLifecycleHostCleanup();
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
