/** Parse whole document journal lines once across the original files and their conflict copies. */
import { createHash } from 'node:crypto';
import { ZodError } from 'zod';
import { expected } from '../domain/errors';
import { sha256 } from '../domain/sha256';
import { noted } from '../ports/errorNotes';
import type { DocLine } from './documents';
import { parseFamilyLine, type FamilyLine } from './familyJournal';
import { compareLines } from './journalOrder';
import type { Folder } from './logRepository';
import { dealFilePattern, terminatedLines } from './ownFile';
import { parseWordLine, type WordLine } from './wordJournal';

type FileKind = 'docs' | 'families' | 'words';
export type ReplayLine = { kind: 'docs'; line: DocLine } | { kind: 'families'; line: FamilyLine }
  | { kind: 'words'; line: WordLine };
type OwnFile = { complete: boolean; hash: ReturnType<typeof createHash>; pending: ReplayLine[] };

export function readLines(
  shared: Pick<Folder, 'read'>, names: string[], dealId: string, ownNames: string[], alreadyNoted: Set<string>,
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
  const unreadable: string[] = [];
  for (const name of names) {
    const kind = name.startsWith('docs-') ? 'docs' : name.startsWith('words-') ? 'words' : 'families';
    const source = kind + ':' + (patterns[kind].exec(name)?.[1] ?? name);
    const file = own.get(name);
    const text = readPeerOrOwn(shared, name, file !== undefined);
    if (text === undefined) {
      unreadable.push(name);
      continue;
    }
    if (file) {
      file.complete = !text || text.endsWith('\n');
      file.hash.update(text);
    }
    readFileLines(text, name, source, seen, kind);
  }
  const lines = seen.lines.sort((first, second) => compareLines(first.line, second.line));
  return { lines, rejected: seen.rejected, own, unreadable };
}

/** One unreadable peer journal never hides the readable ones (#2466); this PC's own file must be readable. */
function readPeerOrOwn(shared: Pick<Folder, 'read'>, name: string, isOwn: boolean): string | undefined {
  if (isOwn) return shared.read(name) ?? '';
  try {
    return shared.read(name) ?? '';
  } catch (error) {
    noted(error, `reading the peer journal ${name}`);
    return undefined;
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
