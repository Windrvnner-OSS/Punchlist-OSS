// @vitest-environment node
// A runtime opened after the host's stop fired keeps its heartbeat too: its drain still has work to finish, and
// another PC must not take that work over before it ends.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { Store } from '../../src/app/store';
import { tokenHolder } from '../../src/backend/signInToken';
import { resultValue } from '../../src/domain/result';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { fixture, processTimeout } from './hostLifecycleHarness';

it('keeps the heartbeat of a folder runtime opened after the stop fired', async () => {
  const setup = fixture();
  const other = path.join(setup.home, 'other folder');
  mkdirSync(other);
  const host = resultValue(await startHost({
    ...setup, holder: tokenHolder({ waitMs: 0 }), storeServices: hostServices,
  }));
  const retained = vi.spyOn(Store.prototype, 'retainHeartbeat');
  try {
    host.stop();
    await host.changeFolder(other);
    const opened = host.active()?.store;
    expect(opened).toBeDefined();
    expect(retained.mock.contexts).toContain(opened);
  } finally {
    retained.mockRestore();
    await host.close();
    setup.clean();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
