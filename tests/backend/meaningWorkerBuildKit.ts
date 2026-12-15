import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { rolldown } from 'rolldown';

export async function buildWorker(input: string, file: string): Promise<void> {
  const bundle = await rolldown({ input, external: [/^node:/, '@huggingface/transformers'] });
  try {
    await bundle.write({ file, format: 'esm' });
  } finally {
    await bundle.close();
  }
}

const runtime = ['config.json', 'onnx/model_quantized.onnx', 'tokenizer.json', 'tokenizer_config.json'];
const files = ['medium', 'small'].flatMap((model) => runtime.map((file) => model + '/' + file));
const licenses = ['medium/LICENSE', 'small/LICENSE'];

export function fakeModels(directory = tmpdir()) {
  const root = mkdtempSync(join(directory, 'cli build models '));
  const entries: Record<string, Uint8Array> = {};
  for (const name of [...files, ...licenses]) entries[name] = new TextEncoder().encode('content of ' + name);
  const manifest = join(root, 'SHA256SUMS');
  writeFileSync(manifest, [...files, ...licenses].map(
    (name) => createHash('sha256').update(entries[name]).digest('hex') + '  ' + name,
  ).join('\n') + '\n');
  const fetchZip = async () => zipSync(entries);
  return { root, manifest, fetchZip };
}
