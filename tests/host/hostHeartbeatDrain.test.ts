// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { STALE_MS } from '../../src/app/store';
import {
  base, beginEdit, buildFixture, cleanFixture, fixture, processHost, processTimeout, seed,
  registerLifecycleHostCleanup,
} from './hostLifecycleHarness';

beforeAll(() => buildFixture(), processTimeout);
afterAll(() => cleanFixture(), processTimeout);

test('the heartbeat keeps renewing while the runtime close waits after the replies drained', async () => {
  const options = fixture();
  const input = await seed(options);
  const host = await processHost(options, base, { PUNCHLIST_FIXTURE_HOLD_CACHED: '1' });
  try {
    await host.command('advance', 150);
    await host.control.next('cached started');
    await beginEdit(host, input, 'hold');
    const heartbeat = path.join(options.install.preferencesPath, 'heartbeat.json');
    const stamps = (): Record<string, string> => JSON.parse(readFileSync(heartbeat, 'utf8')).alive;
    await host.command('close');
    expect(await host.control.next('shutdown started')).toBe(true);
    // The reply in flight finishes first; the runtime close then waits on the held cached read with nothing in flight.
    host.control.send('release');
    await host.control.next('target');
    await host.control.next('watch stopped');
    const [window] = Object.keys(stamps());
    const before = Date.parse(stamps()[window!]!);
    await host.command('advance', STALE_MS);
    expect(Date.parse(stamps()[window!]!)).toBeGreaterThan(before);
    host.control.send('release cached');
    await host.eof;
  } finally {
    await host.close();
    options.clean();
  }
}, processTimeout);

registerLifecycleHostCleanup();
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
