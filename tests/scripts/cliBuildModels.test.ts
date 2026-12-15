// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { runSync } from '../processChild';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';

import { fakeModels } from '../backend/meaningWorkerBuildKit';
import { checkMeaningModels } from '../../scripts/check-meaning-models.mjs';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';

function temporaryModels() {
  const models = fakeModels();
  onTestFinished(() => rmSync(models.root, { recursive: true, force: true }));
  return models;
}

it('puts both verified models and their licenses beside the built program', async () => {
  const { root, manifest, fetchZip } = temporaryModels();
  const out = join(root, 'dist-cli');
  await buildCli(out, { models: { cache: join(root, 'cache'), fetchZip, manifest } });
  await expect(checkMeaningModels(join(out, 'meaning-models'), { manifest })).resolves.toBeUndefined();
  expect(existsSync(join(out, 'meaning-worker.mjs'))).toBe(true);
  expect(existsSync(join(out, 'meaning-models', 'SHA256SUMS'))).toBe(true);
}, processTimeout);

it('a build without the models option writes no model folder and needs no network', async () => {
  const { root } = temporaryModels();
  const out = join(root, 'dist-cli');
  await buildCli(out);
  await buildCli(out, { realModel: false });
  expect(existsSync(join(out, 'meaning-models'))).toBe(false);
}, processTimeout);

it('uses a wider listing page only in the scale proof build', async () => {
  const builds = join(process.cwd(), 'out');
  mkdirSync(builds, { recursive: true });
  const out = mkdtempSync(join(builds, 'cli-page-'));
  onTestFinished(() => rmSync(out, { recursive: true, force: true }));
  const cli = join(out, 'punchlist.mjs');
  const help = () => {
    const output = join(out, 'help.txt');
    const fd = openSync(output, 'w');
    try {
      const result = runSync(process.execPath, [cli, 'questions', '--help'], {
        timeout: processTimeout, stdio: ['ignore', fd, 'pipe'], encoding: 'utf8',
      });
      if (result.error) throw result.error;
      expect(result.status, result.stderr).toBe(0);
      return readFileSync(output, 'utf8');
    } finally {
      closeSync(fd);
    }
  };
  const standIn = join(process.cwd(), 'tests/cli/proof/standInStopEvery.ts');
  await buildCli(out, { realModel: false, standIn, observeStopProof: true, proofPageSize: 2000 });
  expect(help()).toContain('Lists show 2000 rows a page');
  await buildCli(out);
  expect(help()).toContain('Lists show 25 rows a page');
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
