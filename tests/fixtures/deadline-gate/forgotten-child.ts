import { writeFileSync } from 'node:fs';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { startChild } from '../../processChild';
import { withProcessWorkLimitForTest } from '../../processChildLadder';
import { processDeadlines } from '../../setup/processDeadlines';
import { noted } from '../../../src/ports/errorNotes';
import { processRunning } from '../../../src/backend/processIdentity';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

describe('assertion leaves the owned process to its watchdog', () => {
  let child: ReturnType<typeof startChild>;
  test('the original ready assertion fails', async () => {
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    child = withProcessWorkLimitForTest(2_500, () => startChild({
      name: 'forgotten fixture', file: process.execPath,
      args: ['-e', "require('node:fs').writeSync(1, 'ready'); setInterval(() => {}, 1000);"],
      onOutput: (_stream, text) => { if (text.includes('ready')) markReady(); },
    }));
    await Promise.race([ready, child.result]);
    expect('original ready assertion').toBe('intentional failure');
  });
  afterEach(async () => {
    try {
      expect(child.pid).toBeDefined();
      await vi.waitFor(() => expect(processRunning(child.pid!)).toBe(false), { timeout: 3_400 });
      writeFileSync('watchdog-confirmed', 'yes');
    } catch (error) {
      // Reclaim on an oracle failure, without inserting a finally in the failed test body.
      await child?.stop('hard').catch((cleanup) => noted(cleanup, 'emergency cleanup of forgotten fixture'));
      throw error;
    }
  });
});
