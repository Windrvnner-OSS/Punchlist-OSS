import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const meaningModelManifest = new URL('../vendor/meaning-models/SHA256SUMS', import.meta.url);
const models = ['medium', 'small'];
const runtime = ['config.json', 'onnx/model_quantized.onnx', 'tokenizer.json', 'tokenizer_config.json'];
const stagingFiles = ['README.md', 'SHA256SUMS'];
const runtimePaths = models.flatMap((model) => runtime.map((file) => model + '/' + file));
/** The model payload files pinned by SHA256SUMS, including each model's license. */
export const bundledFiles = [...runtimePaths, ...models.map((model) => model + '/LICENSE')];

function checksums(manifest) {
  const entries = new Map();
  for (const line of readFileSync(manifest, 'utf8').trimEnd().split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
    if (!match || !bundledFiles.includes(match[2]) || entries.has(match[2])) {
      throw new Error('Invalid meaning model checksum entry: ' + line);
    }
    entries.set(match[2], match[1]);
  }
  for (const file of bundledFiles) {
    if (!entries.has(file)) throw new Error('Missing meaning model checksum: ' + file);
  }
  return entries;
}

function* payload(root, folder = '') {
  for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
    // A download in progress keeps its files in a working folder of its own (#1739).
    if (!folder && entry.name.startsWith('.tmp-')) continue;
    const name = folder ? folder + '/' + entry.name : entry.name;
    if (entry.isDirectory()) yield* payload(root, name);
    else yield name;
  }
}

function assertPinnedManifest(root, manifest) {
  if (!readFileSync(join(root, 'SHA256SUMS')).equals(readFileSync(manifest))) {
    throw new Error('Bundled meaning model manifest differs from the pinned manifest.');
  }
}

export async function checkMeaningModels(
  root, { manifest = meaningModelManifest, licenses = true, bundled = false } = {},
) {
  if (bundled) assertPinnedManifest(root, manifest);
  const hashes = checksums(manifest);
  const required = licenses ? bundledFiles : runtimePaths;
  const allowed = new Set([...required, ...stagingFiles]);
  for (const file of payload(root)) {
    if (!allowed.has(file)) throw new Error('Unexpected model file: ' + file);
  }
  for (const file of required) {
    const fullPath = join(root, file);
    const stat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!stat?.isFile() || !stat.size) throw new Error('Missing or invalid model file: ' + file);
    const expected = hashes.get(file);
    if (!expected) continue;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(fullPath)) hash.update(chunk);
    if (hash.digest('hex') !== expected) throw new Error('Meaning model checksum mismatch: ' + file);
  }
}

export async function verifySmokeStaging(root, options) {
  if (!existsSync(root) || readdirSync(root).every((entry) => stagingFiles.includes(entry))) return false;
  await checkMeaningModels(root, options);
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(process.argv[2] ?? 'vendor/meaning-models');
  try {
    await checkMeaningModels(root);
    console.log('Verified both meaning models.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
