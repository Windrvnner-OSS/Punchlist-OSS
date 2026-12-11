// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';
import { processTimeout } from './hostLifecycleHarness';

test('a scripted proof build swaps the stand-in and uses keyword search', async () => {
  mkdirSync('out', { recursive: true });
  const dir = mkdtempSync(path.resolve('out/cli-standin-'));
  try {
    const script = path.resolve('tests/cli/proof/standInMarker.ts');
    await buildCli(dir, { realModel: false, standIn: script });
    const host = readFileSync(path.join(dir, 'host.mjs'), 'utf8');
    expect(host).toContain('scripted-stand-in-marker');
    // The proof fixture has no staged meaning model, so its document search must use the word index.
    expect(host).toContain('meaningSearch: flag(false,');
    await expect(buildCli(dir, { realModel: true, standIn: script })).rejects.toThrow(/stand-in/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
