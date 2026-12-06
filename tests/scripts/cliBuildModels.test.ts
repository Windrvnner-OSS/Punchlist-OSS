// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { expect, it, onTestFinished } from 'vitest';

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
  writeFileSync(manifest, files.map(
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
}, 120_000);

it('a build without the models option writes no model folder and needs no network', async () => {
  const { root } = fakeModels();
  const out = join(root, 'dist-cli');
  await buildCli(out);
  await buildCli(out, { realModel: false });
  expect(existsSync(join(out, 'meaning-models'))).toBe(false);
}, 120_000);

it('the command line skips the models when asked to', () => {
  const { root } = fakeModels();
  const out = join(root, 'dist-cli');
  execFileSync(process.execPath, ['scripts/cli-build.mjs', out, '--without-models'], { stdio: 'pipe' });
  expect(existsSync(join(out, 'host.mjs'))).toBe(true);
  expect(existsSync(join(out, 'meaning-models'))).toBe(false);
}, 120_000);
