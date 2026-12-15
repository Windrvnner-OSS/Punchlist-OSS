/** Parse whole document journal lines once across the original files and their conflict copies. */
import { createHash } from 'node:crypto';
import { ZodError } from 'zod';
import { expected } from '../domain/errors';
import { sha256 } from '../domain/sha256';
import { noted } from '../ports/errorNotes';
import type { DocLine } from './documents';
import { parseFamilyLine, type FamilyLine } from './familyJournal';
import { sameJournalIdentity, sameJournalMetadata, type JournalCursor } from './journalFolder';
import { compareLines } from './journalOrder';
import type { Folder } from './logRepository';
import { dealFilePattern, terminatedLines } from './ownFile';
import { parseWordLine, type WordLine } from './wordJournal';

type FileKind = 'docs' | 'families' | 'words';
export type ReplayLine = { kind: 'docs'; line: DocLine } | { kind: 'families'; line: FamilyLine }
  | { kind: 'words'; line: WordLine };
type OwnFile = { complete: boolean; hash: ReturnType<typeof createHash>; pending: ReplayLine[] };

export type MeasuredFolder = Pick<Folder, 'size' | 'modifiedAt' | 'journalCursor'>;
export type Mark = JournalCursor | { size: number; time: number | undefined };
export type JournalSnapshot = { files: string[]; marks: Map<string, Mark> };

export function sameMark(left: Mark | null | undefined, right: Mark): boolean {
  if (!left) return false;
  if ('time' in left) return 'time' in right && left.size === right.size && left.time === right.time;
  return 'ino' in right && sameJournalIdentity(left, right) && sameJournalMetadata(left, right);
}

export function marksOf(folder: MeasuredFolder, files: string[]): JournalSnapshot {
  const marks = new Map<string, Mark>();
  for (const name of files) {
    try {
      const mark = markOf(folder, name);
      if (mark) marks.set(name, mark);
    } catch (error) {
      noted(error, `measuring the document journal ${name}`);
    }
  }
  return { files, marks };
}

export function markOf(folder: MeasuredFolder, name: string): Mark | null {
  if (folder.journalCursor) return folder.journalCursor(name);
  const size = folder.size(name);
  return size < 0 ? null : { size, time: folder.modifiedAt?.(name) };
}

export function matchesMarks(previous: Map<string, Mark> | undefined, current: Map<string, Mark>): boolean {
  return previous?.size === current.size && [...current].every(([name, mark]) => sameMark(previous.get(name), mark));
}

export function readLines(
  shared: Pick<Folder, 'read'>, names: readonly string[], dealId: string, ownNames: string[],
  alreadyNoted: Set<string>, marks: ReadonlyMap<string, { size: number }>,
  lastRead?: ReadonlyMap<string, string>,
) {
  const seen: LineReplay = {
    lines: [], rejected: new Set(), valid: new Set(), invalid: new Map(), alreadyNoted,
  };
  const patterns = {
    docs: dealFilePattern('docs', dealId), families: dealFilePattern('families', dealId),
    words: dealFilePattern('words', dealId),
  };
  const own = new Map(ownNames.map((name): [string, OwnFile] =>
    [name, { complete: true, hash: createHash('sha256'), pending: [] }]));
  const completeReads = new Map<string, string>();
  let complete = true;
  for (const name of names) {
    const mark = marks.get(name);
    const text = mark ? readJournalFile(shared, name) : null;
    const whole = text !== null && (text === '' || text.endsWith('\n'))
      && Buffer.byteLength(text) === mark?.size;
    if (!whole) complete = false;
    // Remember only complete reads of files still in the listing (#2466).
    const remembered = whole ? text : lastRead?.get(name);
    if (typeof remembered === 'string') completeReads.set(name, remembered);
    const file = own.get(name);
    if (file) {
      file.complete = whole;
      if (text !== null) file.hash.update(text);
    }
    const replayText = text === null || whole ? text ?? remembered : withRemembered(text, remembered);
    if (typeof replayText !== 'string') continue;
    const kind = name.startsWith('docs-') ? 'docs' : name.startsWith('words-') ? 'words' : 'families';
    const source = kind + ':' + (patterns[kind].exec(name)?.[1] ?? name);
    readFileLines(replayText, name, source, seen, kind);
  }
  const lines = seen.lines.sort((first, second) => compareLines(first.line, second.line));
  return { lines, rejected: seen.rejected, own, complete, completeReads };
}

/**
 * A partial read of a listed file keeps the rows of its last complete read and adds any new complete rows (#2466).
 * Journals only grow, so repeated rows are harmless.
 */
function withRemembered(text: string, remembered: string | undefined): string {
  if (remembered === undefined || text.startsWith(remembered) || text === remembered) return text;
  const wholeLines = text.slice(0, text.lastIndexOf('\n') + 1);
  return remembered + wholeLines;
}

export function readJournalFile(shared: Pick<Folder, 'read'>, name: string): string | null {
  try {
    return shared.read(name);
  } catch (error) {
    noted(error, `reading the document journal ${name}`);
    return null;
  }
}

type LineReplay = {
  lines: ReplayLine[];
  rejected: Set<string>;
  valid: Set<string>;
  invalid: Map<string, { error: unknown }>;
  alreadyNoted: Set<string>;
};

function readFileLines(text: string, name: string, source: string, seen: LineReplay, kind: FileKind) {
  const occurrences = new Map<string, number>();
  let offset = 0;
  for (const raw of terminatedLines(text)) {
    const position = { raw, name, source, offset };
    offset += Buffer.byteLength(raw) + 1;
    // A valid line and its sync-conflict copy count as one observation.
    const key = kind + ':' + raw;
    if (!raw || seen.valid.has(key)) continue;
    const invalid = seen.invalid.get(key);
    if (invalid) {
      noteRejectedLine(position, invalid.error, occurrences, seen.rejected, seen.alreadyNoted);
      continue;
    }
    try {
      seen.lines.push(readLine(raw, kind));
      seen.valid.add(key);
    } catch (error) {
      seen.invalid.set(key, { error });
      noteRejectedLine(position, error, occurrences, seen.rejected, seen.alreadyNoted);
    }
  }
}

class InvalidObservation extends Error {}

function readLine(raw: string, kind: FileKind): ReplayLine {
  const line = JSON.parse(raw) as DocLine;
  if (line?.v !== 1) {
    const version = line?.v;
    const described = typeof version === 'object' && version !== null ? 'non-scalar value' : String(version);
    throw new InvalidObservation(`Unsupported document journal version: ${described}`);
  }
  if (kind === 'words') return { kind, line: parseWordLine(line) };
  if (kind === 'families') return { kind, line: parseFamilyLine(line) };
  if (typeof line.docId !== 'string') throw new InvalidObservation('The document observation has no text docId');
  if (typeof line.at !== 'string') throw new InvalidObservation('The document observation has no text at field');
  return { kind, line };
}

/** The nth occurrence of identical corrupt bytes in a sync copy is the same rejection, not an extra one. */
function noteRejectedLine(
  { raw, name, source, offset }: { raw: string; name: string; source: string; offset: number },
  error: unknown, occurrences: Map<string, number>, rejected: Set<string>, alreadyNoted: Set<string>,
): void {
  const occurrence = (occurrences.get(raw) ?? 0) + 1;
  occurrences.set(raw, occurrence);
  const key = `${source}:${sha256(Buffer.from(raw))}:${occurrence}`;
  if (rejected.has(key) || alreadyNoted.has(key)) {
    expected(error, SyntaxError, InvalidObservation, ZodError);
  } else {
    noted(error, `reading a document observation in ${name} at offset ${offset}`);
  }
  rejected.add(key);
}
