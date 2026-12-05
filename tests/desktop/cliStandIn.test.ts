// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';
import { processTimeout } from './hostLifecycleHarness';

test('a build can swap the host stand-in model for a scripted one, and refuses when the stand-in line moved',
  async () => {
  mkdirSync('out', { recursive: true });
  const dir = mkdtempSync(path.resolve('out/cli-standin-'));
  try {
    const script = path.resolve('tests/cli/proof/standInMarker.ts');
    await buildCli(dir, { realModel: false, standIn: script });
    expect(readFileSync(path.join(dir, 'host.mjs'), 'utf8')).toContain('scripted-stand-in-marker');
    await expect(buildCli(dir, { realModel: true, standIn: script })).rejects.toThrow(/stand-in/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, processTimeout * 3);
