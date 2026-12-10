// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { expect, it, onTestFinished, vi } from 'vitest';

import { checkMeaningModels } from '../../scripts/check-meaning-models.mjs';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';

const runtime = ['config.json', 'onnx/model_quantized.onnx', 'tokenizer.json', 'tokenizer_config.json'];
const files = ['medium', 'small'].flatMap((model) => runtime.map((file) => model + '/' + file));
const licenses = ['medium/LICENSE', 'small/LICENSE'];

function fakeModels() {
  const root = mkdtempSync(join(tmpdir(), 'cli build models '));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const entries: Record<string, Uint8Array> = {};
  for (const name of [...files, ...licenses]) entries[name] = new TextEncoder().encode('content of ' + name);
  const manifest = join(root, 'SHA256SUMS');
  writeFileSync(manifest, [...files, ...licenses].map(
    (name) => createHash('sha256').update(entries[name]).digest('hex') + '  ' + name,
  ).join('\n') + '\n');
  const fetchZip = async () => zipSync(entries);
  return { root, manifest, fetchZip };
}

it('puts both verified models and their licenses beside the built program', async () => {
  const { root, manifest, fetchZip } = fakeModels();
  const out = join(root, 'dist-cli');
  await buildCli(out, { models: { cache: join(root, 'cache'), fetchZip, manifest } });
  await expect(checkMeaningModels(join(out, 'meaning-models'), { manifest })).resolves.toBeUndefined();
  expect(existsSync(join(out, 'meaning-worker.mjs'))).toBe(true);
}, processTimeout);

it('a build without the models option writes no model folder and needs no network', async () => {
  const { root } = fakeModels();
  const out = join(root, 'dist-cli');
  await buildCli(out);
  await buildCli(out, { realModel: false });
  expect(existsSync(join(out, 'meaning-models'))).toBe(false);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
