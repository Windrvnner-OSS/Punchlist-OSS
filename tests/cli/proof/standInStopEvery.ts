// The 2,000-question stop proof keeps both question change journals on disk. Its resumed batch tests
// which drafts run again, not sudden power loss. Omit hardware flushes only while that batch runs.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { resumedDraftFiles } from './resumedDraftFiles';

export { standInScript } from './standInHold';

const marker = process.env.PUNCHLIST_PROOF_RESUMED_BATCH;
if (marker && path.basename(process.argv[1] ?? '') === 'host.mjs') {
  const flush = fs.fsyncSync;
  fs.fsyncSync = (fd) => {
    if (!fs.existsSync(marker)) flush(fd);
  };
  syncBuiltinESMExports();
}

export function localFolderFixture<F extends Parameters<typeof resumedDraftFiles>[0]>(folder: F): F {
  return marker ? resumedDraftFiles(folder, () => fs.existsSync(marker)) : folder;
}
