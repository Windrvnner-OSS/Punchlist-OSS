import fs from 'node:fs';
import type { ConvertInfo } from './convert';
import { temporaryFileName } from './temporaryFile.mjs';

/** Run a conversion into its own working file beside the target, then move it into place; no working file stays. */
export async function publishStagedPdf(
  out: string,
  run: (part: string) => Promise<{ had?: number }>,
  info?: ConvertInfo,
): Promise<string> {
  const part = temporaryFileName(out, '.part');
  try {
    const result = await run(part);
    if (!fs.existsSync(part)) throw new Error('no PDF was produced');
    if (info && result.had !== undefined) info.tracked = result.had;
    fs.renameSync(part, out);
    return out;
  } finally {
    fs.rmSync(part, { force: true });
  }
}
