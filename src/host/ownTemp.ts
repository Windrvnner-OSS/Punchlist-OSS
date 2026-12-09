import { makePrivateFolder } from '../backend/temporaryFile.mjs';

/**
 * Makes the program's own folder the system temp folder for this process and every program it starts (LibreOffice
 * too): `os.tmpdir()` reads `TMPDIR` on Linux and `TEMP` or `TMP` on Windows (Node's `os.tmpdir` documentation). Every
 * working folder the app makes then lies in a place the start-up sweep covers (#2040) and no other program shares,
 * and the shared system temp folder holds nothing of ours.
 * Decision: the program's temporary files live in its own folder, `<work>/temp`.
 */
export function useOwnTempFolder(folder: string, env: NodeJS.ProcessEnv = process.env): void {
  makePrivateFolder(folder);
  if (process.platform === 'win32') {
    env.TEMP = folder;
    env.TMP = folder;
  } else {
    env.TMPDIR = folder;
  }
}
