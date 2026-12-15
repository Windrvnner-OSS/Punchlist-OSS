// Puts the verified meaning search models beside the built program, where the host looks for them (#1739).
// Same shape as the bundled LibreOffice copy: the program looks in one folder beside itself, packaging fills it.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { bundledFiles, checkMeaningModels, meaningModelManifest } from './check-meaning-models.mjs';
import { ensureMeaningModels } from './fetch-meaning-models.mjs';

/**
 * @param {string} outDir the built program's folder
 * @param {{ cache?: string, fetchZip?: () => Promise<Uint8Array>, manifest?: string | URL }} options
 */
export async function bundleMeaningModels(
  outDir, { cache = 'vendor/meaning-models', fetchZip, manifest = meaningModelManifest } = {},
) {
  await ensureMeaningModels(cache, { fetchZip, manifest });
  const target = join(outDir, 'meaning-models');
  for (const file of bundledFiles) {
    mkdirSync(dirname(join(target, file)), { recursive: true });
    copyFileSync(join(cache, file), join(target, file));
  }
  copyFileSync(manifest, join(target, 'SHA256SUMS'));
  await checkMeaningModels(target, { manifest, bundled: true });
}
