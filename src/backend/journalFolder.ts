import type { Folder } from './folder';

export type JournalCursor = {
  dev: bigint;
  ino: bigint;
  size: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

export type ObserveAppend = (before: JournalCursor, after: JournalCursor) => void;

export type JournalRead =
  | { kind: 'missing' }
  | { kind: 'unchanged'; cursor: JournalCursor }
  | { kind: 'suffix' | 'whole'; cursor: JournalCursor; bytes: Uint8Array };

export interface JournalFolder extends Pick<Folder, 'append'> {
  readJournalBytes(name: string, cursor?: JournalCursor): JournalRead;
  writeJournalBytes(name: string, bytes: Uint8Array): void;
  syncJournalFile(name: string, cursor: JournalCursor): void;
}

export function sameJournalIdentity(left: JournalCursor, right: JournalCursor): boolean {
  return left.ino !== 0n && sameJournalFileFields(left, right);
}

/** Unlike the fast-path test, this may be used alongside independently verified whole bytes. */
export function sameJournalFileFields(left: JournalCursor, right: JournalCursor): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export function sameJournalMetadata(left: JournalCursor, right: JournalCursor): boolean {
  return left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

export function sameJournalCursor(left: JournalCursor | undefined, right: JournalCursor): boolean {
  return !!left && sameJournalIdentity(left, right) && sameJournalMetadata(left, right);
}

const nameOf = (id: string) => `ops-${id}.json`;

export function rememberJournalIds(
  folder: JournalFolder, ids: Record<string, string>, lastIds: Record<string, string>,
): void {
  for (const [place, id] of Object.entries(ids)) {
    if (!lastIds[place] || folder.readJournalBytes(nameOf(id)).kind !== 'missing') {
      lastIds[place] = id;
    }
  }
}

export function carryJournal(folder: JournalFolder, from: string, to: string): void {
  if (folder.readJournalBytes(nameOf(to)).kind !== 'missing') {
    return;
  }
  const source = folder.readJournalBytes(nameOf(from));
  if (source.kind === 'whole') {
    folder.writeJournalBytes(nameOf(to), source.bytes);
  }
}
