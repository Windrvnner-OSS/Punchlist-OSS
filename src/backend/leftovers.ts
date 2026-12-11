import fs from 'node:fs';
import path from 'node:path';
import { isKind } from '../domain/errors';
import { atOrInside, cleanupPath, cleanupPaths, overlapsCleanup } from './cleanupPaths';
import { processRunning } from './processIdentity';
import { isRetainedStagingFolder } from './temporaryFile.mjs';

/**
 * A working file the app made beside its target: `<name>.<pid>-<uuid>.tmp` or `.part` (`temporaryFile.mjs`). The uuid
 * is a version 4 one, as `randomUUID` makes them.
 */
const WORKING_FILE =
  /\.(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:tmp|part)$/;
/** A staging folder (`makeStagingFolder`): `punchlist-staging-[<owner>.]<pid>-<six letters or digits>`. */
const STAGING_FOLDER = /^punchlist-staging-(?:(.+)\.)?(\d+)-[A-Za-z0-9]{6}$/;

export interface SweepOptions {
  /** the install that owns staging folders in a shared folder; without it only this PC's own kinds are removed */
  owner?: string;
  /** Limit a dedicated private sweep to its own working filenames. */
  workingPrefix?: RegExp;
  /** how many folder levels to look into, the first being `root` itself (default: all) */
  depth?: number;
  /** whether a process with this pid is running (default: `processRunning`, which counts a zombie as gone) */
  alive?: (pid: number) => boolean;
  /** folders (and what is inside them) the sweep neither enters nor removes, such as the team folder */
  skip?: readonly string[];
  /** the sweep ends at the next entry once this is aborted (a host that is stopping does not keep walking folders) */
  stop?: AbortSignal;
  /** told of a leftover that could not be removed or checked, with the error as it came; the sweep goes on */
  report?: (path: string, error: unknown) => void;
}

/** The pid in the name of something the app made, or null when the name is not one of the app's own. */
function leftoverPid(entry: fs.Dirent, owner: string | undefined): number | null {
  if (entry.isFile() && owner === undefined) return Number(WORKING_FILE.exec(entry.name)?.[1] ?? NaN) || null;
  if (!entry.isDirectory()) return null;
  const staging = STAGING_FOLDER.exec(entry.name);
  return staging && staging[1] === owner ? Number(staging[2]) : null;
}

/** Whether the user running the app made this (a shared machine's temp folder holds other users' leftovers too). */
async function isMine(at: string): Promise<boolean> {
  return process.getuid === undefined || (await fs.promises.lstat(at)).uid === process.getuid();
}

/** One sweep: what it removes is counted, what it could not check or remove is reported. */
class Sweep {
  removed = 0;
  private readonly alive: (pid: number) => boolean;

  constructor(private readonly options: SweepOptions, private readonly skip: readonly string[]) {
    this.alive = options.alive ?? processRunning;
  }

  async visit(folder: string, levels: number): Promise<void> {
    if (isRetainedStagingFolder(path.basename(folder)) || this.skip.some((root) => atOrInside(folder, root))) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(folder, { withFileTypes: true });
    } catch (error) {
      if (!isKind(error, 'ENOENT')) this.options.report?.(folder, error);
      return;
    }
    for (const entry of entries) {
      if (this.options.stop?.aborted) return;
      await this.look(path.join(folder, entry.name), entry, levels);
    }
  }

  private async look(at: string, entry: fs.Dirent, levels: number): Promise<void> {
    const prefix = this.options.workingPrefix;
    if (prefix && (!entry.isFile() || !prefix.test(entry.name))) return;
    const pid = leftoverPid(entry, this.options.owner);
    if (pid === null) {
      if (entry.isDirectory() && levels > 1) await this.visit(at, levels - 1);
    } else if (!this.alive(pid)) {
      await this.removeIfMine(at, entry.isDirectory());
    }
  }

  private async removeIfMine(at: string, recursive: boolean): Promise<void> {
    try {
      if (!await isMine(at) || this.options.stop?.aborted) return;
      // #2156: An alias can change while the sweep waits on the filesystem.
      const current = this.options.skip?.flatMap(cleanupPaths) ?? [];
      if (overlapsCleanup(at, [...this.skip, ...current])) return;
      await fs.promises.rm(at, { recursive, force: true });
      this.removed++;
    } catch (error) {
      this.options.report?.(at, error);
    }
  }
}

/**
 * Remove what a process that is gone left behind under `root`: its working files and its staging folders (#2040).
 * A name must match the app's own pattern exactly and name a pid that is not running, so a file of a person's, a
 * file another command is writing right now and anything half-matching are never touched. Links inside `root` are not
 * followed. Returns how many were removed.
 */
export async function sweepLeftovers(root: string, options: SweepOptions = {}): Promise<number> {
  const skip = options.skip?.flatMap(cleanupPaths) ?? [];
  const scan = cleanupPath(root);
  if (skip.some((excluded) => atOrInside(path.resolve(root), excluded))) return 0;
  const sweep = new Sweep(options, skip);
  await sweep.visit(scan, options.depth ?? Infinity);
  return sweep.removed;
}
