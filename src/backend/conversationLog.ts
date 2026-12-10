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
import { createHash } from 'node:crypto';
import type { Folder } from './logRepository';
import { samePerson } from '../domain/names';
import type { ConversationStore, KeptMessage } from '../ports';
import { errorChainText, failedAs, ok, fail, type Failure, type Result } from '../domain/result';
import { decodeSuggested, type SuggestedEntry } from '../domain/suggested';
import { missingCopiedFact } from '../domain/suggestionPair';
import { suggestionLog, type SuggestionLine } from './conversationLogSuggestions';
import { appendOwn, healOwn, wholeLines } from './ownFile';
import { chained } from '../domain/errors';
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
/** A number can be reused after restart with an unreadable copy. Compare content on an exact tie (#2087). */
function later(left: Line, right: Line): boolean {
  const time = compareAt(left.at, right.at);
  if (time !== 0) return time > 0;
  if (left.pc !== right.pc) return left.pc > right.pc;
  if (left.seq !== right.seq) return left.seq > right.seq;
  return canon(left) > canon(right);
}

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

type Take = (line: Line, raw: string) => boolean;

function takeLines(text: string, take: Take): void {
  // A line cut short by a crash or a partial sync does not have its ending yet.
  for (const raw of wholeLines(text)) {
    try {
      const line = parseLine(raw);
      if (line) take(line, raw);
    } catch (error) {
      noted(error, 'reading a conversation line');
    }
  }
}

/** The same content, whatever order its fields come in. */
function canon(value: unknown): string {
  return JSON.stringify(value, (_key, field) => {
    if (!field || typeof field !== 'object' || Array.isArray(field)) return field;
    const sorted = Object.entries(field).sort(([left], [right]) => left < right ? -1 : Number(left > right));
    return Object.fromEntries(sorted);
  });
}

const same = (a: KeptMessage, b: KeptMessage) => canon(a) === canon(b);

/** The shared folder refused a line: full, or out of reach with the text of what was thrown (#1646). */
function notShared(error: unknown) {
  if ((error as { code?: string } | null)?.code === 'ENOSPC') {
    noted(error, 'sharing the conversation');
    return fail({ kind: 'storageFull' as const, message: 'The disk is full' });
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
  const message = `This PC’s copy of the conversation could not be written: ${errorChainText(error)}`;
  return { kind: 'failed', message };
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
function readChanged(folder: Readable, sizes: Map<string, number>, name: string, each: Take) {
  const size = folder.size(name);
  if (size < 0 || sizes.get(name) === size) return;
  takeLines(folder.read(name) ?? '', each);
  sizes.set(name, size);
}

/** An unavailable shared folder still leaves this PC's local copy readable. */
function readPeers(shared: Folder, sizes: Map<string, number>, each: Take) {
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
type Position = { seq: number; file: number; at: string };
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
function readCopies(o: ConversationLogOptions, seen: Map<string, number>, take: Take) {
  for (const name of o.local.list()) {
    const match = FILE.exec(name);
    if (match && match[1] === o.installId) readChanged(o.local, seen, name, take);
  }
}

function readLog(o: ConversationLogOptions, position: Position, watchers: ReadonlySet<() => void>) {
  // An unchanged shared or local file is left unopened.
  const seen = new Map<string, number>();
  const seenLocal = new Map<string, number>();
  // Hashes keep the line's identity without holding slices of every file read.
  const ids = new Set<string>();
  const messages: MessageLines = new Map();
  const suggestions = suggestionLog(later);
  let heldFor: string | undefined;
  let peerChanged = false;

  function take(line: Line, raw: string) {
    if (compareAt(line.at, position.at) > 0) position.at = line.at;
    if (line.pc === o.installId) position.seq = Math.max(position.seq, line.seq);
    const id = createHash('sha256').update(raw).digest('base64');
    if (ids.has(id)) return false;
    ids.add(id);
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
    readPeers(o.shared, seen, (line, raw) => {
      // A load or a no-op save can see a peer's lines before the watcher polls.
      const changed = take(line, raw);
      if (changed && watchers.size) peerChanged = true;
      return changed;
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

type BatchLine = { line: Line; raw: string };
type Batch = { name: string; lines: BatchLine[]; text: string };

/** Order valid times by the instant they represent, not their fractional-second spelling. */
function compareAt(left: string, right: string): number {
  if (left === right) return 0;
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) return leftTime - rightTime;
  if (Number.isFinite(leftTime)) return 1;
  if (Number.isFinite(rightTime)) return -1;
  return left < right ? -1 : 1;
}

/** A conversation's clock follows both observed and issued times, even if the wall clock rolls back (#2087). */
function nextTime(now: string, previous: string): string {
  if (compareAt(now, previous) > 0) return now;
  const next = new Date(Date.parse(previous) + 1);
  // Move past a peer with a higher PC id, since PC id breaks equal-time ties.
  return Number.isFinite(next.valueOf()) ? next.toISOString() : previous;
}

function prepareBatch(o: ConversationLogOptions, position: Position, key: string, payloads: Payload[]): Batch {
  const by = o.user();
  const now = o.clock?.() ?? new Date().toISOString();
  const at = nextTime(now, position.at);
  position.at = at;
  const lines = payloads.map((payload): BatchLine => {
    const line: Line = {
      v: 'm' in payload ? messageVersion(payload.m) : 1,
      pc: o.installId, seq: ++position.seq, at, by, key, ...payload,
    };
    return { line, raw: JSON.stringify(line) };
  });
  const text = lines.map(({ raw }) => raw).join('\n') + '\n';
  const name = () => `talk-${o.installId}-${position.file}.jsonl`;
  const size = o.local.size(name());
  if (size > 0 && size + Buffer.byteLength(text) > (o.segmentBytes ?? 1_000_000)) position.file++;
  return { name: name(), lines, text };
}

/** A torn save commits only the exact whole lines in its local file, not the unwritten remainder (#2087). */
function recoverBatch(local: Folder, batch: Batch, take: Take, error: unknown) {
  let committed: BatchLine[];
  noted(error, 'saving the conversation locally');
  try {
    const whole = new Set(wholeLines(local.read(batch.name) ?? ''));
    committed = batch.lines.filter(({ raw }) => whole.has(raw));
  } catch (readError) {
    noted(readError, 'reading the local conversation file after a failed append');
    const failure = failedAs('failed', 'The local conversation save could not be confirmed', error);
    return { ...failure, localOutcomeUnknown: true as const };
  }
  for (const { line, raw } of committed) take(line, raw);
  if (committed.length === batch.lines.length) {
    return { ...failedAs('unreachable', 'The conversation is awaiting sharing', error), keptLocally: true as const };
  }
  const savedMessageIds = committed.flatMap(({ line }) => 'm' in line ? [line.m.id] : []);
  const problem = copyNotWritten(error);
  if (!savedMessageIds.length) return fail(problem);
  const message = 'Conversation partly saved on this PC. ' + problem.message;
  return { ...fail({ ...problem, message }), savedMessageIds };
}

function saveBatch(o: ConversationLogOptions, log: ReturnType<typeof readLog>, batch: Batch) {
  const { name, text, lines } = batch;
  // Let the next refresh measure and read the new contents. No post-commit probe can fail the save.
  log.seenLocal.delete(name);
  log.seen.delete(name);
  let refused: unknown;
  try {
    refused = appendOwn(o.shared, o.local, name, text, 'local-first');
  } catch (error) {
    return recoverBatch(o.local, batch, log.take, error);
  }
  for (const { line, raw } of lines) log.take(line, raw);
  if (refused) return { ...notShared(refused), keptLocally: true as const };
  return ok(undefined);
}

function logWriter(o: ConversationLogOptions, position: Position, log: ReturnType<typeof readLog>) {
  return function save(key: string, fresh: () => Payload[]) {
    let batch: Batch;
    try {
      log.refresh();
      const payloads = fresh();
      if (!payloads.length) return ok(undefined);
      batch = prepareBatch(o, position, key, payloads);
    } catch (error) {
      return fail(copyNotWritten(chained('preparing the conversation save', error)));
    }
    return saveBatch(o, log, batch);
  };
}

export function conversationLog(o: ConversationLogOptions): Required<ConversationStore> & { close(): void } {
  const watchers = new Set<() => void>();
  const position = { seq: -1, file: 0, at: '' };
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
