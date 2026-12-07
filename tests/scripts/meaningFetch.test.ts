// @vitest-environment node
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { zipSync } from 'fflate';
import { expect, it, onTestFinished } from 'vitest';

import { checkMeaningModels } from '../../scripts/check-meaning-models.mjs';
import { ensureMeaningModels } from '../../scripts/fetch-meaning-models.mjs';

const runtime = ['config.json', 'onnx/model_quantized.onnx', 'tokenizer.json', 'tokenizer_config.json'];
const names = ['medium', 'small'].flatMap((model) => [
  ...runtime.map((file) => model + '/' + file),
  model + '/LICENSE',
]);
const bytes = (text: string) => new TextEncoder().encode(text);

/** A complete fake payload as zip entries, and the manifest that pins its runtime files. */
function payload(extra: Record<string, string> = {}) {
  const entries: Record<string, Uint8Array> = {};
  for (const name of names) entries[name] = bytes('content of ' + name);
  for (const [name, text] of Object.entries(extra)) entries[name] = bytes(text);
  const sums = names.map(
    (name) => createHash('sha256').update(entries[name]).digest('hex') + '  ' + name,
  );
  return { zip: zipSync(entries), sums };
}

function workspace(sums: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'meaning fetch '));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, 'SHA256SUMS');
  writeFileSync(manifest, sums.join('\n') + '\n');
  const dir = join(root, 'models');
  mkdirSync(dir);
  writeFileSync(join(dir, 'README.md'), 'tracked readme');
  return { dir, manifest };
}

function counting(zip: Uint8Array) {
  const calls = { count: 0 };
  return { calls, fetchZip: async () => { calls.count += 1; return zip; } };
}

const leftovers = (dir: string) => readdirSync(dir).filter((entry) => entry.startsWith('.tmp-'));

it('fetches into an empty folder and keeps the tracked files', async () => {
  const { zip, sums } = payload();
  const { dir, manifest } = workspace(sums);
  const { calls, fetchZip } = counting(zip);
  await ensureMeaningModels(dir, { fetchZip, manifest });
  expect(calls.count).toBe(1);
  await expect(checkMeaningModels(dir, { manifest })).resolves.toBeUndefined();
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('tracked readme');
  expect(leftovers(dir)).toEqual([]);
});

it('fetches into a folder that does not exist yet', async () => {
  const { zip, sums } = payload();
  const { dir, manifest } = workspace(sums);
  rmSync(dir, { recursive: true });
  await ensureMeaningModels(dir, { fetchZip: counting(zip).fetchZip, manifest });
  await expect(checkMeaningModels(dir, { manifest })).resolves.toBeUndefined();
});

it('uses a valid cache without fetching', async () => {
  const { zip, sums } = payload();
  const { dir, manifest } = workspace(sums);
  await ensureMeaningModels(dir, { fetchZip: counting(zip).fetchZip, manifest });
  const { calls, fetchZip } = counting(zip);
  await ensureMeaningModels(dir, { fetchZip, manifest });
  expect(calls.count).toBe(0);
});

it('replaces a changed or extra cached file', async () => {
  const { zip, sums } = payload();
  const { dir, manifest } = workspace(sums);
  await ensureMeaningModels(dir, { fetchZip: counting(zip).fetchZip, manifest });
  writeFileSync(join(dir, 'medium/config.json'), 'tampered');
  writeFileSync(join(dir, 'small/extra.bin'), 'stray');
  const { calls, fetchZip } = counting(zip);
  await ensureMeaningModels(dir, { fetchZip, manifest });
  expect(calls.count).toBe(1);
  expect(existsSync(join(dir, 'small/extra.bin'))).toBe(false);
  await expect(checkMeaningModels(dir, { manifest })).resolves.toBeUndefined();
});

it('rejects a payload with a wrong checksum and leaves the cache as it was', async () => {
  const { zip, sums } = payload();
  const { dir, manifest } = workspace(sums.map((line) => line.replace(/^./, (c) => (c === '0' ? '1' : '0'))));
  await expect(ensureMeaningModels(dir, { fetchZip: counting(zip).fetchZip, manifest }))
    .rejects.toThrow('checksum mismatch');
  expect(readdirSync(dir)).toEqual(['README.md']);
});

it.each(['../escape.txt', '/absolute.txt', 'C:/drive.txt', 'medium/../../escape.txt', 'README.md', 'medium/extra.bin'])(
  'refuses the zip entry name %s', async (name) => {
    const { zip, sums } = payload({ [name]: 'bad' });
    const { dir, manifest } = workspace(sums);
    await expect(ensureMeaningModels(dir, { fetchZip: counting(zip).fetchZip, manifest }))
      .rejects.toThrow(name);
    expect(readdirSync(dir)).toEqual(['README.md']);
    expect(existsSync(join(dirname(dir), 'escape.txt'))).toBe(false);
  },
);

it('fails on a truncated zip and removes its working folder', async () => {
  const { zip, sums } = payload();
  const { dir, manifest } = workspace(sums);
  await expect(ensureMeaningModels(dir, { fetchZip: async () => zip.slice(0, 100), manifest })).rejects.toThrow();
  expect(readdirSync(dir)).toEqual(['README.md']);
});

it('reports a download that fails', async () => {
  const { sums } = payload();
  const { dir, manifest } = workspace(sums);
  const fetchZip = async () => { throw new Error('download stopped'); };
  await expect(ensureMeaningModels(dir, { fetchZip, manifest })).rejects.toThrow('download stopped');
});

it('clears a working folder left behind by an interrupted run', async () => {
  const { zip, sums } = payload();
  const { dir, manifest } = workspace(sums);
  await ensureMeaningModels(dir, { fetchZip: counting(zip).fetchZip, manifest });
  mkdirSync(join(dir, '.tmp-abandoned'));
  writeFileSync(join(dir, '.tmp-abandoned', 'half.bin'), 'half');
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(join(dir, '.tmp-abandoned'), twoHoursAgo, twoHoursAgo);
  const { calls, fetchZip } = counting(zip);
  await ensureMeaningModels(dir, { fetchZip, manifest });
  expect(calls.count).toBe(0);
  expect(leftovers(dir)).toEqual([]);
});

it('removes a stray file at the top of the cache so later builds can reuse it', async () => {
  const { zip, sums } = payload();
  const { dir, manifest } = workspace(sums);
  writeFileSync(join(dir, 'extra.bin'), 'stray');
  await ensureMeaningModels(dir, { fetchZip: counting(zip).fetchZip, manifest });
  expect(existsSync(join(dir, 'extra.bin'))).toBe(false);
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('tracked readme');
  const { calls, fetchZip } = counting(zip);
  await ensureMeaningModels(dir, { fetchZip, manifest });
  expect(calls.count).toBe(0);
});

it('leaves the working folder of a run that is still going alone', async () => {
  const { zip, sums } = payload();
  const { dir, manifest } = workspace(sums);
  mkdirSync(join(dir, '.tmp-other-run'));
  writeFileSync(join(dir, '.tmp-other-run', 'half.bin'), 'half');
  writeFileSync(join(dir, 'extra.bin'), 'stray');
  await ensureMeaningModels(dir, { fetchZip: counting(zip).fetchZip, manifest });
  expect(readFileSync(join(dir, '.tmp-other-run', 'half.bin'), 'utf8')).toBe('half');
  expect(existsSync(join(dir, 'extra.bin'))).toBe(false);
  rmSync(join(dir, '.tmp-other-run'), { recursive: true });
  await expect(checkMeaningModels(dir, { manifest })).resolves.toBeUndefined();
});

it('finishes cleanly when another run installs the models while this one downloads', async () => {
  const { zip, sums } = payload();
  const { dir, manifest } = workspace(sums);
  const otherRun = async () => {
    await ensureMeaningModels(dir, { fetchZip: async () => zip, manifest });
    return zip;
  };
  await ensureMeaningModels(dir, { fetchZip: otherRun, manifest });
  await expect(checkMeaningModels(dir, { manifest })).resolves.toBeUndefined();
  expect(leftovers(dir)).toEqual([]);
});
