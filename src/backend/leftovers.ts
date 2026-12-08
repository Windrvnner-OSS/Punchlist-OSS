import fs from 'node:fs';
import path from 'node:path';

/** A working file the app made beside its target: `<target>.<pid>-<uuid>.tmp` or `.part` (`temporaryFile.mjs`). */
const WORKING_FILE = /\.(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:tmp|part)$/;
/** A staging folder (`makeStagingFolder`): `punchlist-staging-[<owner>.]<pid>-<six letters or digits>`. */
const STAGING_FOLDER = /^punchlist-staging-(?:(.+)\.)?(\d+)-[A-Za-z0-9]{6}$/;

export interface SweepOptions {
  /** the install that owns staging folders in a shared folder; without it only this PC's own kinds are removed */
  owner?: string;
  /** how many folder levels to look into, the first being `root` itself (default: all) */
  depth?: number;
  /** whether a process with this pid is running (default: signal 0 reaches it) */
  alive?: (pid: number) => boolean;
  /** folders (and what is inside them) the sweep neither enters nor removes, such as the team folder */
  skip?: readonly string[];
  /** told of a leftover that could not be removed, with the error as it came; the sweep goes on */
  report?: (path: string, error: unknown) => void;
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** The pid in the name of something the app made, or null when the name is not one of the app's own. */
function leftoverPid(entry: fs.Dirent, owner: string | undefined): number | null {
  if (entry.isFile() && owner === undefined) return Number(WORKING_FILE.exec(entry.name)?.[1] ?? NaN) || null;
  if (!entry.isDirectory()) return null;
  const staging = STAGING_FOLDER.exec(entry.name);
  return staging && staging[1] === owner ? Number(staging[2]) : null;
}

/** Whether the user running the app made this (the temp folder of a shared machine holds other users' leftovers too). */
async function isMine(at: string): Promise<boolean> {
  if (process.getuid === undefined) return true;
  try {
    return (await fs.promises.lstat(at)).uid === process.getuid();
  } catch {
    return false;
  }
}

/**
 * Remove what a process that is gone left behind under `root`: its working files and its staging folders (#2040).
 * A name must match the app's own pattern exactly and name a pid that is not running, so a file of a person's, a
 * file another command is writing right now and anything half-matching are never touched. Links are not followed.
 * Returns how many were removed.
 */
export async function sweepLeftovers(root: string, options: SweepOptions = {}): Promise<number> {
  const { owner, depth = Infinity, alive = running, report, skip = [] } = options;
  let removed = 0;
  async function visit(folder: string, levels: number): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(folder, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') report?.(folder, error);
      return;
    }
    for (const entry of entries) {
      const at = path.join(folder, entry.name);
      if (skip.some((kept) => at === kept)) continue;
      const pid = leftoverPid(entry, owner);
      if (pid === null) {
        if (entry.isDirectory() && levels > 1) await visit(at, levels - 1);
      } else if (!alive(pid) && await isMine(at)) {
        try {
          await fs.promises.rm(at, { recursive: true, force: true });
          removed++;
        } catch (error) {
          report?.(at, error);
        }
      }
    }
  }
  await visit(root, depth);
  return removed;
}
