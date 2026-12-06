// Fetches the pinned meaning search models once, verifies them, and keeps them in vendor/meaning-models/.
// The release link is only where the files are downloaded from; SHA256SUMS is what pins their content.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { unzipSync } from 'fflate';
import { checkMeaningModels } from './check-meaning-models.mjs';

export const releaseUrl =
  'https://github.com/Windrvnner-OSS/Punchlist-OSS/releases/download/Meaning-Models-1/meaning-models.zip';
const downloadLimitMs = 10 * 60 * 1000;
const workingPrefix = '.tmp-';
const modelFolders = ['medium', 'small'];

/** Downloads the release zip and checks that all of it arrived. */
export async function downloadZip(url = releaseUrl) {
  const response = await fetch(url, { signal: AbortSignal.timeout(downloadLimitMs) });
  if (!response.ok) throw new Error(`Downloading the meaning models failed: HTTP ${response.status} from ${url}`);
  const body = new Uint8Array(await response.arrayBuffer());
  const expected = Number(response.headers.get('content-length'));
  if (expected && body.length !== expected) {
    throw new Error(`Downloading the meaning models stopped early: got ${body.length} of ${expected} bytes`);
  }
  return body;
}

/** An entry name must stay inside the folder it is extracted into. */
function unsafeName(name) {
  return name.startsWith('/') || name.includes('\\') || /^[A-Za-z]:/.test(name) || name.split('/').includes('..');
}

function extract(zip, into) {
  const entries = unzipSync(zip);
  for (const [name, data] of Object.entries(entries)) {
    if (unsafeName(name)) throw new Error('Refused a meaning model archive entry outside its folder: ' + name);
    if (name.endsWith('/')) continue;
    const target = join(into, ...name.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
}

/** Replaces only the model folders, so the tracked README and checksums beside them stay. */
function swapIn(staged, dir) {
  for (const folder of modelFolders) {
    rmSync(join(dir, folder), { recursive: true, force: true });
    renameSync(join(staged, folder), join(dir, folder));
  }
}

/** A run that was interrupted can leave its working folder behind. */
function clearWorkingFolders(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith(workingPrefix)) rmSync(join(dir, entry), { recursive: true, force: true });
  }
}

/**
 * Makes sure `dir` holds both verified models. A valid cache is used as is; a missing, changed or incomplete one
 * is replaced from the release (#1739).
 * @param {string} dir
 * @param {{ fetchZip?: () => Promise<Uint8Array>, manifest?: string | URL }} options
 */
export async function ensureMeaningModels(dir, { fetchZip = downloadZip, manifest } = {}) {
  clearWorkingFolders(dir);
  const options = manifest ? { manifest } : undefined;
  try {
    await checkMeaningModels(dir, options);
    return;
  } catch {
    // Missing or invalid: fetch below.
  }
  const zip = await fetchZip();
  mkdirSync(dir, { recursive: true });
  const staged = join(dir, workingPrefix + randomBytes(6).toString('hex'));
  try {
    extract(zip, staged);
    await checkMeaningModels(staged, options);
    swapIn(staged, dir);
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
