// @vitest-environment node
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
}, 120_000);

it('a build without the models option writes no model folder and needs no network', async () => {
  const { root } = fakeModels();
  const out = join(root, 'dist-cli');
  await buildCli(out);
  await buildCli(out, { realModel: false });
  expect(existsSync(join(out, 'meaning-models'))).toBe(false);
}, 120_000);


it('uses a wider listing page only in the scale proof build', async () => {
  const builds = join(process.cwd(), 'out');
  mkdirSync(builds, { recursive: true });
  const out = mkdtempSync(join(builds, 'cli-page-'));
  onTestFinished(() => rmSync(out, { recursive: true, force: true }));
  const cli = join(out, 'punchlist.mjs');
  const help = async () => {
    const output = join(out, 'help.txt');
    const fd = openSync(output, 'w');
    const child = spawn(process.execPath, [cli, 'questions', '--help'], { stdio: ['ignore', fd, 'inherit'] });
    closeSync(fd);
    const [code] = await once(child, 'close');
    expect(code).toBe(0);
    return readFileSync(output, 'utf8');
  };
  const standIn = join(process.cwd(), 'tests/cli/proof/standInHold.ts');
  await buildCli(out, { realModel: false, standIn, proofPageSize: 2000 });
  expect(await help()).toContain('Lists show 2000 rows a page');
  await buildCli(out);
  expect(await help()).toContain('Lists show 25 rows a page');
}, 120_000);
