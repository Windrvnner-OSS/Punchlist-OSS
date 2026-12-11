import { createHash } from 'node:crypto';
import { counts } from './checkRoundFacts';
import type { Folder } from './folder';
import { dealFiles, healOwn, wholeLines } from './ownFile';
import type { RLine } from './rounds';

type JournalLine = { n?: number; at: string };
type JournalFolder = Pick<Folder, 'list' | 'read' | 'append'> & Partial<Pick<Folder, 'size' | 'modifiedAt'>>;

interface JournalOptions<Line extends JournalLine> {
  shared?: JournalFolder;
  local?: Folder;
  checksName(dealId: string): string;
  held: ReadonlyMap<string, string>;
  parseLine(row: string): Line | undefined;
  roundsEndedBy(line: Line): string[];
}

/** Hash the serialized line so the dedup set does not retain slices of entire files. */
export function lineKey(line: string): string {
  return createHash('sha256').update(line).digest('base64');
}

function freshReader<Line extends JournalLine>() {
  return {
    files: new Map<string, { len: number; bytes: number }>(),
    rows: [] as { line: Line; position: number }[],
    once: new Set<string>(),
    ended: new Set<string>(),
    next: 0,
  };
}

type Reader<Line extends JournalLine> = ReturnType<typeof freshReader<Line>>;

export function orderedLines<Line extends JournalLine>(reader: Reader<Line>): Line[] {
  const byAt = (first: Line, second: Line) => (first.at < second.at ? -1 : first.at > second.at ? 1 : 0);
  return [...reader.rows]
    .sort((first, second) => (first.line.n ?? 0) - (second.line.n ?? 0)
      || byAt(first.line, second.line) || first.position - second.position)
    .map(({ line }) => line);
}

function takeLines<Line extends JournalLine>(
  reader: Reader<Line>, options: JournalOptions<Line>, text: string, from: number,
): void {
  // A serialized line in a file and its conflict copy counts once.
  for (const row of wholeLines(text, from, reader.once, lineKey)) {
    if (!row.trim()) continue;
    const line = options.parseLine(row);
    if (!line) continue;
    reader.rows.push({ line, position: reader.next++ });
    for (const id of options.roundsEndedBy(line)) reader.ended.add(id);
  }
}

/** Returns false when a removed or replaced file requires replay of the whole deal. */
function readShared<Line extends JournalLine>(
  reader: Reader<Line>, options: JournalOptions<Line>, shared: JournalFolder, names: string[],
): boolean {
  if ([...reader.files.keys()].some((name) => !names.includes(name))) return false;
  for (const name of names) {
    const had = reader.files.get(name);
    const size = shared.size?.(name) ?? -2;
    if (had && size >= 0 && size === had.bytes) continue;
    const text = shared.read(name) ?? '';
    if (had && (text.length < had.len || (had.len > 0 && text.charCodeAt(had.len - 1) !== 10))) return false;
    const upto = text.lastIndexOf('\n') + 1;
    takeLines(reader, options, text, had?.len ?? 0);
    // Read again next time if the last line is still being written.
    reader.files.set(name, { len: upto, bytes: upto === text.length ? size : -1 });
  }
  return true;
}

/** One cached reader per deal (docs/architecture.md, Checks, and how PCs share them). */
export function checkJournal<Line extends JournalLine>(options: JournalOptions<Line>) {
  const { shared, local, checksName, held } = options;
  const readers = new Map<string, Reader<Line>>();

  async function readLog(dealId: string): Promise<Reader<Line>> {
    const ownName = checksName(dealId);
    if (shared?.size) healOwn(shared, local, ownName);
    let reader = readers.get(dealId) ?? freshReader<Line>();
    readers.set(dealId, reader);
    if (!shared) {
      // The held log only grows, so read only what is new (#2009).
      const text = held.get(ownName) ?? '';
      takeLines(reader, options, text, reader.files.get(ownName)?.len ?? 0);
      reader.files.set(ownName, { len: text.length, bytes: -1 });
    } else {
      const names = dealFiles(await shared.list(), 'checks', dealId);
      for (let pass = 0; pass < 2; pass++) {
        if (readShared(reader, options, shared, names)) break;
        reader = freshReader<Line>();
        readers.set(dealId, reader);
      }
    }
    return reader;
  }

  return { readLog, readers };
}

/** A later item outcome wins, except within the same round, where all PCs use the same counting rule. */
export function keep<Line extends RLine>(latest: Map<string, Line>, line: Line): void {
  if (!line.item || !line.result) return;
  const current = latest.get(line.item);
  const sameRound = current && current.round && current.round === line.round;
  latest.set(line.item, sameRound ? counts(current, line, (row) => row.result === 'finding') : line);
}

type OutcomeLine = RLine & { full?: { round?: string; done?: string } };

/** The latest item outcomes and the state recorded by completed checks, in journal order. */
export function reduceOutcomes<Line extends OutcomeLine>(rows: readonly Line[]) {
  const latest = new Map<string, Line>();
  let done: string[] | undefined;
  let known: string[] | undefined;
  let full: (NonNullable<Line['full']> & { at: string }) | undefined;
  let fullPc: string | undefined;
  for (const line of rows) {
    if (line.full) {
      const recorded = line.full as NonNullable<Line['full']>;
      const kept = full && recorded.round && full.round === recorded.round && (fullPc ?? '') <= (line.pc ?? '');
      if (!kept) {
        full = { ...recorded, at: recorded.done ?? line.at };
        fullPc = line.pc;
      }
    } else if (line.done) {
      done = line.done.items;
      known = line.done.docs ?? known;
    } else {
      keep(latest, line);
    }
  }
  return { latest, done, known, full };
}
