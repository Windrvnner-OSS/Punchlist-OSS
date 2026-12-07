// @vitest-environment node
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

import { checkMeaningModels } from '../../scripts/check-meaning-models.mjs';
import { ensureMeaningModels } from '../../scripts/fetch-meaning-models.mjs';
import { counting, payload, workspace } from './meaningFetchKit';

// The second model folder cannot be moved in, as on Windows when a file in it is open (#1739).
const failure = vi.hoisted(() => ({ installFirst: false, on: false }));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      if (failure.on && to.endsWith('small')) {
        // Another run got there first: its copy of the folder is already in place.
        if (failure.installFirst) real.renameSync(from, to);
        throw new Error('EPERM: the folder is in use');
      }
      real.renameSync(from, to);
    },
  };
});

it('accepts the cache when another run installed the folder this run could not', async () => {
  const { zip, sums } = payload();
  const { dir, manifest } = workspace(sums);
  Object.assign(failure, { on: true, installFirst: true });
  await ensureMeaningModels(dir, { fetchZip: counting(zip).fetchZip, manifest });
  Object.assign(failure, { on: false });
  await expect(checkMeaningModels(dir, { manifest })).resolves.toBeUndefined();
});

it('raises the failure when the cache does not verify, and the next build fetches again', async () => {
  const { zip, sums } = payload();
  const { dir, manifest } = workspace(sums);
  Object.assign(failure, { on: true, installFirst: false });
  await expect(ensureMeaningModels(dir, { fetchZip: counting(zip).fetchZip, manifest }))
    .rejects.toThrow('EPERM');
  Object.assign(failure, { on: false });
  expect(existsSync(join(dir, 'small'))).toBe(false);
  const { calls, fetchZip } = counting(zip);
  await ensureMeaningModels(dir, { fetchZip, manifest });
  expect(calls.count).toBe(1);
  await expect(checkMeaningModels(dir, { manifest })).resolves.toBeUndefined();
});
