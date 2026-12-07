// @vitest-environment node
// Shared fixtures for the model download tests: a fake payload, its manifest, and a scratch cache folder.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { onTestFinished } from 'vitest';

const runtime = ['config.json', 'onnx/model_quantized.onnx', 'tokenizer.json', 'tokenizer_config.json'];
const names = ['medium', 'small'].flatMap((model) => [
  ...runtime.map((file) => model + '/' + file),
  model + '/LICENSE',
]);
const bytes = (text: string) => new TextEncoder().encode(text);

/** A complete fake payload as zip entries, and the manifest that pins its runtime files. */
export function payload(extra: Record<string, string> = {}) {
  const entries: Record<string, Uint8Array> = {};
  for (const name of names) entries[name] = bytes('content of ' + name);
  for (const [name, text] of Object.entries(extra)) entries[name] = bytes(text);
  const sums = names.map(
    (name) => createHash('sha256').update(entries[name]).digest('hex') + '  ' + name,
  );
  return { zip: zipSync(entries), sums };
}

export function workspace(sums: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'meaning fetch '));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, 'SHA256SUMS');
  writeFileSync(manifest, sums.join('\n') + '\n');
  const dir = join(root, 'models');
  mkdirSync(dir);
  writeFileSync(join(dir, 'README.md'), 'tracked readme');
  return { dir, manifest };
}

export function counting(zip: Uint8Array) {
  const calls = { count: 0 };
  return { calls, fetchZip: async () => { calls.count += 1; return zip; } };
}

export const leftovers = (dir: string) => readdirSync(dir).filter((entry) => entry.startsWith('.tmp-'));

