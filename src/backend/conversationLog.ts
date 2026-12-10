import { diskFull } from './repositoryFailures';
/**
 * Conversations kept in the synced folder, so a person who starts one at the office picks it up at home.
 *
 *   shared (synced) folder   talk-<install id>-<number>.jsonl   this PC's finished messages and suggestion facts
 *   local folder             talk-<install id>-<number>.jsonl   a full copy of the same, put back if the sync loses lines
 *
 * A line is { v: 1, pc, seq, at, by, key, m }: `by` is the person, `key` the conversation (`deal:<id>:<conv>`, `f:…`, …)
 * and `m` the message. A message is never edited in place: an answer retried is written again under the same id, and the
 * newest line for an id wins. Messages and pending replies are kept for the next host session.
 * A suggestion line has `s` in place of `m` and records one fact about a question suggested for an answer.
 * Every PC reads every `talk-*.jsonl` file, and returns only the conversations of the person signed in. The files are
 * readable by anyone with the folder, as the deal records are (nothing in them is privileged).
 *
 * Kept apart from the record files on purpose: a conversation is one person's, never a shared record, and never needs a
 * person to choose between versions. Two PCs adding to the same conversation each keep their messages.
 */
import type { Folder } from './logRepository';
import { samePerson } from '../domain/names';
import type { ConversationStore, KeptMessage } from '../ports';
import { errorChainText, errorText, failedAs, ok, fail, type Failure, type Result } from '../domain/result';
import { decodeSuggested, type SuggestedEntry } from '../domain/suggested';
import { missingCopiedFact } from '../domain/suggestionPair';
import { suggestionLog, type SuggestionLine } from './conversationLogSuggestions';
import { appendLocal, appendOwn, healOwn, wholeLines } from './ownFile';
import { noted } from '../ports/errorNotes';

interface ConversationLogOptions {
  shared: Folder; local: Folder;
  /** this install's id (the repository's) */
  installId: string;
  /** the person signed in */
  user: () => string;
  clock?: () => string;
  /** a file this big is finished with and the next one started (default 1 MB) */
  segmentBytes?: number;
  /** how often another PC's lines are looked for while something is watching (default 5 s) */
  pollMs?: number;
}

export interface LineHeader {
  v: 1 | 2;
  pc: string;
  seq: number;
  at: string;
  by: string;
  key: string;
}
type MessageLine = LineHeader & { m: KeptMessage };
type Line = MessageLine | SuggestionLine;

const FILE = /^talk-(.+)-(\d+)\.jsonl$/;
const later = (a: LineHeader, b: LineHeader) =>
  a.at !== b.at ? a.at > b.at : a.pc !== b.pc ? a.pc > b.pc : a.seq > b.seq;

function parseLine(raw: string): Line | null {
  const line = JSON.parse(raw);
  if (!line || (line.v !== 1 && line.v !== 2) || typeof line.pc !== 'string' || !Number.isInteger(line.seq)
      || typeof line.at !== 'string' || typeof line.by !== 'string' || typeof line.key !== 'string') return null;
  if ('s' in line) {
    const entry = decodeSuggested(line.s);
    if (line.v !== 1 || !entry || 'm' in line || (line.copy !== undefined && line.copy !== true)) return null;
    return { ...line, s: entry };
  }
  const message = line.m;
  if (!message || typeof message.id !== 'string' || typeof message.text !== 'string'
      || (message.role !== 'me' && message.role !== 'ai')
      || (message.state !== 'done' && message.state !== 'failed')) return null;
  if (line.v !== messageVersion(message)) return null;
  return line;
}

/** Older readers must not treat unfinished replies or the new thread layout as ordinary messages. */
function messageVersion(message: KeptMessage): 1 | 2 {
  return message.ending !== undefined || message.thread !== undefined ? 2 : 1;
}

function parse(text: string): Line[] {
  const out: Line[] = [];
  // A line cut short by a crash or a partial sync does not have its ending yet.
  for (const raw of wholeLines(text)) {
    try {
      const line = parseLine(raw);
      if (line) out.push(line);
    } catch (error) {
      noted(error, 'reading a conversation line');
      // A damaged line does not cost the others in its file.
    }
  }
  return out;
}

/** the same message, whatever order its fields come in (a reader may have reordered them) */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
const same = (a: KeptMessage, b: KeptMessage) => canon(a) === canon(b);

/** The shared folder refused a line: full, or out of reach with the text of what was thrown (#1646). */
function notShared(error: unknown) {
  if ((error as { code?: string } | null)?.code === 'ENOSPC') {
    return fail(diskFull(error));
  }
  return failedAs('unreachable', 'The Punchlist folder could not be written', error);
}

/** Brings the log up to date and reads from it; a throw is the folder not being read, with its thrown text kept. */
function loaded<Value>(refresh: () => void, read: () => Value): Result<Value> {
  try {
    refresh();
    return ok(read());
  } catch (error) {
    return failedAs('unreachable', 'The Punchlist folder could not be read', error);
  }
}

/** this PC's copy could not be written: for want of room (`reason: 'diskFull'`, said as that) or for another cause */
function copyNotWritten(error: unknown): Failure {
  if ((error as { code?: string } | null)?.code === 'ENOSPC') {
    return { kind: 'failed', message: 'The disk is full', reason: 'diskFull', cause: errorChainText(error) };
  }
  return { kind: 'failed', message: `This PC’s copy of the conversation could not be written: ${errorText(error)}` };
}

function freshMessages(messages: KeptMessage[], have: Map<string, MessageLine> | undefined) {
  return messages.flatMap((message) => {
    const saved = have?.get(message.id)?.m;
    const finished = message.state === 'done' || message.state === 'failed';
    return finished && (!saved || !same(saved, message)) ? [{ m: message }] : [];
  });
}

function watchLog(watchers: Set<() => void>, changed: () => boolean, pollMs: number) {
  let timer: ReturnType<typeof setInterval> | undefined;
  function stop() {
    if (timer) clearInterval(timer);
    timer = undefined;
  }
  return {
    watch(onChange: () => void) {
      watchers.add(onChange);
      timer ??= setInterval(() => {
        try {
          if (changed()) for (const notify of watchers) notify();
        } catch (error) {
          noted(error, 'checking the conversation files');
          // Look again at the next tick.
        }
      }, pollMs);
      return () => {
        watchers.delete(onChange);
        if (!watchers.size) stop();
      };
    },
    close() {
      stop();
      watchers.clear();
    },
  };
}

type Readable = Pick<Folder, 'size' | 'read'>;

/** An unchanged file is already folded. */
function readChanged(folder: Readable, sizes: Map<string, number>, name: string, each: (line: Line) => void) {
  const size = folder.size(name);
  if (size < 0 || sizes.get(name) === size) return;
  for (const line of parse(folder.read(name) ?? '')) each(line);
  sizes.set(name, size);
}

/** An unavailable shared folder still leaves this PC's local copy readable. */
function readPeers(shared: Folder, sizes: Map<string, number>, each: (line: Line) => void) {
  let names: string[];
  try {
    names = shared.list();
  } catch (error) {
    noted(error, 'listing the conversation files');
    return;
  }
  for (const name of names) {
    if (!FILE.test(name)) continue;
    try {
      readChanged(shared, sizes, name, each);
    } catch (error) {
      noted(error, 'reading a conversation file');
      // Read this file again next time.
    }
  }
}

/** Messages sort in the order they were said, with the question before the answer at the same time. */
function messageThreads(conversations: Map<string, Map<string, MessageLine>> | undefined) {
  function order(left: MessageLine, right: MessageLine) {
    if (left.m.at !== right.m.at) return left.m.at < right.m.at ? -1 : 1;
    if (left.m.role !== right.m.role) return left.m.role === 'me' ? -1 : 1;
    if (left.at !== right.at) return left.at < right.at ? -1 : 1;
    return left.seq - right.seq;
  }
  return Object.fromEntries(Array.from(conversations ?? [], ([key, messages]) =>
    [key, [...messages.values()].sort(order).map((line) => line.m)]));
}

type MessageLines = Map<string, Map<string, MessageLine>>;
type Position = { seq: number; file: number };
type Payload = { m: KeptMessage } | Pick<SuggestionLine, 's' | 'copy'>;

function takeMessage(conversations: MessageLines, line: MessageLine) {
  let messages = conversations.get(line.key);
  if (!messages) conversations.set(line.key, messages = new Map());
  const current = messages.get(line.m.id);
  if (current && !later(line, current)) return false;
  messages.set(line.m.id, line);
  return true;
}

/** This PC's own segments: those on this PC and those only in the shared folder, so a lost local one is backfilled. */
function ownNames(o: ConversationLogOptions): string[] {
  let shared: string[] = [];
  try {
    shared = o.shared.list();
  } catch (error) {
    noted(error, 'listing the shared conversation files');
  }
  return [...new Set([...o.local.list(), ...shared])].sort();
}

/** Restore this PC's own lines if sync lost them, and find its last segment. */
function healCopies(o: ConversationLogOptions, position: Position) {
  for (const name of ownNames(o)) {
    const match = FILE.exec(name);
    if (match && match[1] === o.installId) {
      healOwn(o.shared, o.local, name);
      position.file = Math.max(position.file, +match[2]);
    }
  }
}

/** The PC copy also holds lines the shared folder may lack. Skip a failed append's partial tail. */
function readCopies(o: ConversationLogOptions, seen: Map<string, number>, take: (line: Line) => void) {
  for (const name of o.local.list()) {
    const match = FILE.exec(name);
    if (match && match[1] === o.installId) readChanged(o.local, seen, name, take);
  }
}

function readLog(o: ConversationLogOptions, position: Position, watchers: ReadonlySet<() => void>) {
  // An unchanged shared or local file is left unopened.
  const seen = new Map<string, number>();
  const seenLocal = new Map<string, number>();
  // Only the line IDs of other people's conversations are kept in memory.
  const ids = new Set<string>();
  const messages: MessageLines = new Map();
  const suggestions = suggestionLog(later);
  let heldFor: string | undefined;
  let peerChanged = false;

  function take(line: Line) {
    const id = `${line.pc}.${line.seq}`;
    if (ids.has(id)) return false;
    ids.add(id);
    if (line.pc === o.installId) {
      position.seq = Math.max(position.seq, line.seq);
    }
    if (!samePerson(line.by, heldFor)) return false;
    return 's' in line ? suggestions.take(line) : takeMessage(messages, line);
  }

  function refresh() {
    const me = o.user();
    // When another person signs in, read everything again and keep only their lines.
    if (!samePerson(me, heldFor)) {
      ids.clear();
      messages.clear();
      suggestions.clear();
      seen.clear();
      seenLocal.clear();
      peerChanged = false;
      heldFor = me;
    }
    healCopies(o, position);
    readPeers(o.shared, seen, (line) => {
      // A load or a no-op save can see a peer's lines before the watcher polls.
      if (take(line) && watchers.size) peerChanged = true;
    });
    readCopies(o, seenLocal, take);
  }

  function poll() {
    refresh();
    const changed = peerChanged;
    peerChanged = false;
    return changed;
  }

  return { refresh, poll, take, messages, suggestions, seen, seenLocal };
}

/** A failed size check after a commit must not turn a saved line into a reported failure (#2071). */
function rememberSize(folder: Readable, seen: Map<string, number>, name: string): void {
  try {
    seen.set(name, folder.size(name));
  } catch (error) {
    seen.delete(name);
    noted(error, `checking the size of ${name}`);
  }
}

function logWriter(o: ConversationLogOptions, position: Position, log: ReturnType<typeof readLog>) {
  const clock = o.clock ?? (() => new Date().toISOString());
  const limit = o.segmentBytes ?? 1_000_000;
  const own = () => `talk-${o.installId}-${position.file}.jsonl`;

  function appendLine(line: Line, alreadyRefused?: unknown): unknown {
    const text = JSON.stringify(line) + '\n';
    const size = o.local.size(own());
    if (size > 0 && size + Buffer.byteLength(text) > limit) position.file++;
    const name = own();
    let refused: unknown = alreadyRefused;
    try {
      // once the folder refused a line, no more tries this save: nothing is glued onto a part line
      if (alreadyRefused) appendLocal(o.local, name, text);
      else refused = appendOwn(o.shared, o.local, name, text, 'local-first');
    } catch (error) {
      log.seenLocal.delete(name);
      throw error;
    }
    log.take(line);
    rememberSize(o.local, log.seenLocal, name);
    if (!refused) rememberSize(o.shared, log.seen, name);
    return refused;
  }

  return function save(key: string, fresh: () => Payload[]) {
    let refused: unknown;
    try {
      log.refresh();
      const by = o.user();
      const payloads = fresh();
      if (!payloads.length) return ok(undefined);
      const at = clock();
      for (const payload of payloads) {
        const v = 'm' in payload ? messageVersion(payload.m) : 1;
        const line = { v, pc: o.installId, seq: position.seq + 1, at, by, key, ...payload } as Line;
        refused = appendLine(line, refused);
      }
      return refused ? { ...notShared(refused), keptLocally: true as const } : ok(undefined);
    } catch (error) {
      if (refused) noted(refused, 'sharing a conversation line before a local failure');
      return fail(copyNotWritten(error));
    }
  };
}

export function conversationLog(o: ConversationLogOptions): Required<ConversationStore> & { close(): void } {
  const watchers = new Set<() => void>();
  const position = { seq: -1, file: 0 };
  const log = readLog(o, position, watchers);
  const save = logWriter(o, position, log);

  return {
    async load() {
      return loaded(log.refresh, () => messageThreads(log.messages));
    },
    async loadSuggested() {
      return loaded(log.refresh, () => log.suggestions.read());
    },
    async save(key, messages) {
      return save(key, () => freshMessages(messages, log.messages.get(key)));
    },
    async saveSuggested(key, entry, mode) {
      const suggestion = decodeSuggested(entry);
      if (!suggestion) return fail({ kind: 'failed', message: 'The conversation suggestion could not be read.' });
      let existing: SuggestedEntry | undefined;
      const result = save(key, () => {
        const saved = mode === 'copy' ? log.suggestions.pair(key, suggestion) : undefined;
        if (saved && !missingCopiedFact(saved, suggestion)) {
          existing = saved;
          return [];
        }
        return [mode === 'copy' ? { s: suggestion, copy: true } : { s: suggestion }];
      });
      return result.ok && existing ? { ...result, existing } : result;
    },
    ...watchLog(watchers, log.poll, o.pollMs ?? 5000),
  };
}
