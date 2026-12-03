import { randomUUID } from 'node:crypto';
import { deserialize, serialize } from 'node:v8';
import type { KeptImportChange, KeptImportPart, KeptImportRead } from '../ports';
import { updatedKeptParts } from '../ports/keptImportParts';
import type { Folder } from './logRepository';
import { temporaryFileTarget } from './temporaryFile.mjs';
import { readWindowFile, setAsideWindowFile } from './windowFile';
import { windowLocal } from './windowLocal';

const IMPORTS = 'window-imports.data';
const PART_NAME = /^window-import-(?:(\d+)-)?[0-9a-f-]{36}\.data$/;
const staging = new Set<string>();
type SavedPart = KeptImportPart & { file?: string; stamp?: string };
type ImportSnapshot = { manifest: string | null; parts: SavedPart[] };

function validPart(part: KeptImportPart) {
  return part && typeof part.key === 'string' && typeof part.part === 'string' && Object.hasOwn(part, 'value');
}

function decode(text: string) {
  return deserialize(Buffer.from(text, 'base64')) as unknown;
}

function readManifest(text: string | null): string[] | SavedPart[] {
  if (text === null) return [];
  const manifest = text.startsWith('[');
  const parts: unknown = manifest ? JSON.parse(text) : decode(text);
  const valid = manifest ? (name: unknown) => typeof name === 'string' && PART_NAME.test(name) : validPart;
  if (!Array.isArray(parts) || !parts.every(valid)) throw new Error('The kept imports are unreadable');
  return parts;
}

function stampPart(folder: Folder, file: string) {
  try {
    const modified = folder.modifiedAt?.(file);
    const size = folder.size(file);
    return modified === undefined || size < 0 ? undefined : `${modified}:${size}`;
  } catch {
    return undefined;
  }
}

function partsCurrent(folder: Folder, { parts }: ImportSnapshot) {
  return parts.every(({ file, stamp }) => !file || (stamp !== undefined && stamp === stampPart(folder, file)));
}

function readPart(folder: Folder, entry: string | KeptImportPart): SavedPart | undefined {
  if (typeof entry !== 'string') {
    const { key, part, value } = entry;
    return { key, part, value };
  }
  const stamp = stampPart(folder, entry);
  const text = folder.read(entry);
  if (text === null) return undefined;
  try {
    const value = decode(text) as KeptImportPart;
    return validPart(value) ? { ...value, file: entry, stamp } : undefined;
  } catch {
    return undefined;
  }
}

function loadParts(folder: Folder, warn: (message: string) => void, cached?: ImportSnapshot): ImportSnapshot {
  for (;;) {
    const { manifest, entries } = readWindowFile(folder, IMPORTS, (manifest) => {
      const reused = cached && manifest === cached.manifest && partsCurrent(folder, cached);
      return { manifest, entries: reused ? undefined : readManifest(manifest) };
    }, warn);
    if (!entries && cached) return cached;
    const parts = (entries ?? []).map((entry) => readPart(folder, entry));
    if (parts.every((part) => part !== undefined)) return { manifest, parts };
    if (folder.read(IMPORTS) !== manifest) continue;
    if (setAsideWindowFile(folder, IMPORTS, warn)) return { manifest: null, parts: [] };
  }
}

function removeParts(folder: Folder, files: Iterable<string>) {
  for (const file of files) {
    try {
      folder.remove?.(file);
    } catch {
      // The next successful write retries cleanup.
    }
  }
}

function canSweepPart(folder: Folder, file: string, owner: string | undefined, cutoff: number) {
  // Older releases did not identify the writer. Only sweep legacy files predating this write.
  if (owner === undefined) return (folder.modifiedAt?.(file) ?? Infinity) < cutoff;
  const pid = Number(owner);
  if (pid === process.pid) return !staging.has(file);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function sweepParts(folder: Folder, saved: ImportSnapshot, retired: Set<string>, cutoff: number) {
  try {
    const files = folder.list();
    // A truncated backup may no longer name every part needed for recovery.
    const hasDamagedManifest = files.some((file) => file.startsWith(`${IMPORTS}.damaged-`));
    const live = new Set(saved.parts.map(({ file }) => file));
    for (const file of files) {
      const part = temporaryFileTarget(file);
      const match = PART_NAME.exec(part);
      if (!match || live.has(part) || staging.has(part)) continue;
      if (hasDamagedManifest && file === part) continue;
      if (!retired.has(part) && !canSweepPart(folder, file, match[1], cutoff)) continue;
      if (folder.read(IMPORTS) !== saved.manifest) return;
      removeParts(folder, [file]);
    }
  } catch {
    // A cleanup failure does not undo a committed write.
  }
}

/** Publish an atomic manifest only after every new part is durable. Unchanged workbook parts keep their files. */
function commitParts(folder: Folder, before: ImportSnapshot, after: SavedPart[], cutoff: number): ImportSnapshot {
  const existing = new Set(before.parts);
  const staged: string[] = [];
  let snapshot: ImportSnapshot;
  try {
    const parts = after.map((part) => {
      if (existing.has(part) && part.file) return part as SavedPart & { file: string };
      const { key, part: name, value } = part;
      const file = `window-import-${process.pid}-${randomUUID()}.data`;
      staged.push(file);
      staging.add(file);
      const bytes = serialize({ key, part: name, value });
      folder.write(file, bytes.toString('base64'));
      const copy = deserialize(bytes) as KeptImportPart;
      return { ...copy, file, stamp: stampPart(folder, file) };
    });
    const manifest = JSON.stringify(parts.map(({ file }) => file));
    if (folder.read(IMPORTS) !== before.manifest) throw new Error('The saved imports changed during the write');
    folder.write(IMPORTS, manifest);
    snapshot = { manifest, parts };
  } catch (error) {
    removeParts(folder, staged);
    throw error;
  } finally {
    for (const file of staged) staging.delete(file);
  }
  const live = new Set(snapshot.parts.flatMap(({ file }) => file ? [file] : []));
  const retired = new Set(before.parts.flatMap(({ file }) => file && !live.has(file) ? [file] : []));
  sweepParts(folder, snapshot, retired, cutoff);
  return snapshot;
}

function keptFiles(folder: Folder, warn: (message: string) => void) {
  let snapshot: ImportSnapshot | undefined;
  const load = () => (snapshot = loadParts(folder, warn, snapshot));
  return {
    async read(_onLateOpen: () => void): Promise<KeptImportRead> {
      try {
        return load().parts.map(({ key, part, value }) => ({ key, part, value }));
      } catch {
        return 'unavailable';
      }
    },
    write(changes: readonly KeptImportChange[], replace = false): boolean {
      try {
        const cutoff = Date.now();
        const kept = load();
        const next = updatedKeptParts(replace ? [] : kept.parts, changes);
        snapshot = commitParts(folder, kept, next, cutoff);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** Install-wide, separate from the shared folder and its records. */
export function windowStorage(folder: Folder) {
  const warnings: string[] = [];
  const warn = (message: string) => {
    if (!warnings.includes(message)) warnings.push(message);
  };
  return { local: windowLocal(folder, warn), keptImports: keptFiles(folder, warn), warnings };
}
