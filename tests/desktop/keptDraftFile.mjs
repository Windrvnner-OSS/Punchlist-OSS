import fs from 'node:fs';
import path from 'node:path';

/** Wait until a kept draft is on disk in the window-local file, so a forced exit cannot come before it is saved. */
export async function waitForKeptDraft(home, group, text) {
  const file = path.join(home, 'local', 'window-local.json');
  const deadline = Date.now() + 30_000;
  do {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const entries = saved['kept-drafts']?.[group] ?? [];
      if (entries.some(([, value]) => value === text || value?.text === text)) return;
    } catch (error) {
      // the file is absent before the first write, and Windows refuses a read while the app renames over it: look again
      if (!['ENOENT', 'EPERM', 'EBUSY', 'EACCES'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error(`Kept draft ${JSON.stringify(text)} was not written to ${file} within 30 seconds`);
}
