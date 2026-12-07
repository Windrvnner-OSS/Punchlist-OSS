// Fetches the pinned meaning search models once, verifies them, and keeps them in vendor/meaning-models/.
// The release link is only where the files are downloaded from; SHA256SUMS is what pins their content.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { unzipSync } from 'fflate';
import { bundledFiles, checkMeaningModels } from './check-meaning-models.mjs';

export const releaseUrl =
  'https://github.com/Windrvnner-OSS/Punchlist-OSS/releases/download/Meaning-Models-1/meaning-models.zip';
const downloadLimitMs = 10 * 60 * 1000;
const workingPrefix = '.tmp-';
const trackedFiles = ['README.md', 'SHA256SUMS'];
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

function extract(zip, into) {
  const entries = unzipSync(zip);
  for (const [name, data] of Object.entries(entries)) {
    if (name.endsWith('/')) continue;
    // Only the pinned files are extracted; any other name, including one that climbs out of the folder, is refused.
    if (!bundledFiles.includes(name)) throw new Error('Refused an unexpected meaning model archive entry: ' + name);
    const target = join(into, ...name.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
}

/** Another run's working folder is left alone unless it is old enough to have been abandoned (#1739). */
const abandonedAfterMs = 60 * 60 * 1000;

const isWorkingFolder = (entry) => entry.startsWith(workingPrefix);

/** Drops files that do not belong in the cache. Every run's working folder is kept. */
function dropStrayFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const kept = modelFolders.includes(entry) || trackedFiles.includes(entry) || isWorkingFolder(entry);
    if (!kept) rmSync(join(dir, entry), { recursive: true, force: true });
  }
}

/** Moves the current model folders aside (listed in `aside`), then the verified ones in. */
function installModels(staged, dir, asideId, aside) {
  for (const folder of modelFolders) {
    const target = join(dir, folder);
    if (existsSync(target)) {
      const kept = join(dir, `${workingPrefix}old-${asideId}-${folder}`);
      renameSync(target, kept);
      aside.push({ kept, target });
    }
    renameSync(join(staged, folder), target);
  }
}

/** Puts back the folders that were moved aside, so a failed install leaves the cache as it was. */
function restoreAside(aside) {
  for (const { kept, target } of aside) {
    rmSync(target, { recursive: true, force: true });
    renameSync(kept, target);
  }
}

/**
 * Replaces the model folders. If another run installed its own first and this one cannot, the cache is accepted
 * when it verifies; otherwise the old folders come back and the failure is raised (#1739).
 */
async function swapIn(staged, dir, options) {
  dropStrayFiles(dir);
  const asideId = basename(staged).slice(workingPrefix.length);
  const aside = [];
  try {
    installModels(staged, dir, asideId, aside);
  } catch (failure) {
    try {
      await checkMeaningModels(dir, options);
    } catch {
      restoreAside(aside);
      throw failure;
    }
  }
  for (const { kept } of aside) rmSync(kept, { recursive: true, force: true });
}

/** A run that was interrupted can leave its working folder behind; a run still going keeps its own. */
function clearAbandonedFolders(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    const folder = join(dir, entry);
    const abandoned = Date.now() - statSync(folder).mtimeMs > abandonedAfterMs;
    if (isWorkingFolder(entry) && abandoned) rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Makes sure `dir` holds both verified models. A valid cache is used as is; a missing, changed or incomplete one
 * is replaced from the release (#1739).
 * @param {string} dir
 * @param {{ fetchZip?: () => Promise<Uint8Array>, manifest?: string | URL }} options
 */
export async function ensureMeaningModels(dir, { fetchZip = downloadZip, manifest } = {}) {
  clearAbandonedFolders(dir);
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
    await swapIn(staged, dir, options);
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
