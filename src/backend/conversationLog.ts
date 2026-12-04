/**
 * Conversations kept in the synced folder, so a person who starts one at the office picks it up at home.
 *
 *   shared (synced) folder   talk-<install id>-<number>.jsonl   this PC's finished messages and suggestion facts
 *   local folder             talk-<install id>-<number>.jsonl   a full copy of the same, put back if the sync loses lines
 *
 * A line is { v: 1, pc, seq, at, by, key, m }: `by` is the person, `key` the conversation (`deal:<id>:<conv>`, `f:…`, …)
 * and `m` the message. A message is never edited in place: an answer retried is written again under the same id, and the
 * newest line for an id wins. Only finished messages are written; one still waiting for its answer stays in the window.
 * A suggestion line has `s` in place of `m` and records one fact about a question suggested for an answer.
 * Every PC reads every `talk-*.jsonl` file, and returns only the conversations of the person signed in. The files are
 * readable by anyone with the folder, as the deal records are (nothing in them is privileged).
 *
 * Kept apart from the record files on purpose: a conversation is one person's, never a shared record, and never needs a
 * person to choose between versions. Two PCs adding to the same conversation each keep their messages.
 */
import type { Folder } from './logRepository';
import type { ConversationStore, KeptMessage } from '../ports';
import { errorText, failedAs, ok, fail, type Failure, type Result } from '../domain/result';
import { decodeSuggested, type SuggestedEntry } from '../domain/suggested';
import { groupSuggestionPairs, suggestionPair } from '../domain/suggestionPair';
import { appendOwn, healOwn, holdsFailedAppend, readOwn, wholeLines } from './ownFile';

export interface ConversationLogOptions {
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

interface LineHeader {
  v: 1;
  pc: string;
  seq: number;
  at: string;
  by: string;
  key: string;
}
type MessageLine = LineHeader & { m: KeptMessage };
type SuggestionLine = LineHeader & { s: SuggestedEntry };
type Line = MessageLine | SuggestionLine;
type SuggestionLines = Map<string, Map<string, SuggestionLine[]>>;

const FILE = /^talk-(.+)-(\d+)\.jsonl$/;
const later = (a: LineHeader, b: LineHeader) =>
  a.at !== b.at ? a.at > b.at : a.pc !== b.pc ? a.pc > b.pc : a.seq > b.seq;

function parseLine(raw: string): Line | null {
  const line = JSON.parse(raw);
  if (!line || line.v !== 1 || typeof line.pc !== 'string' || !Number.isInteger(line.seq)
      || typeof line.at !== 'string' || typeof line.by !== 'string' || typeof line.key !== 'string') return null;
  if ('s' in line) {
    const entry = decodeSuggested(line.s);
    return entry && !('m' in line) ? { ...line, s: entry } : null;
  }
  const message = line.m;
  if (!message || typeof message.id !== 'string' || typeof message.text !== 'string'
      || (message.role !== 'me' && message.role !== 'ai')
      || (message.state !== 'done' && message.state !== 'failed')) return null;
  return line;
}

function parse(text: string): Line[] {
  const out: Line[] = [];
  // A line cut short by a crash or a partial sync does not have its ending yet.
  for (const raw of wholeLines(text)) {
    try {
      const line = parseLine(raw);
      if (line) out.push(line);
    } catch {
      // A damaged line does not cost the others in its file.
    }
  }
  return out;
}

/** Conversation suggestion decisions (#1120) are independent of the winning answer line. */
function takeSuggestion(people: SuggestionLines, line: SuggestionLine): true {
  let conversations = people.get(line.by);
  if (!conversations) people.set(line.by, conversations = new Map());
  let lines = conversations.get(line.key);
  if (!lines) conversations.set(line.key, lines = []);
  lines.push(line);
  return true;
}

function newest(lines: SuggestionLine[], matches: (entry: SuggestedEntry) => boolean) {
  let winner: SuggestionLine | undefined;
  for (const line of lines) {
    if (matches(line.s) && (!winner || later(line, winner))) winner = line;
  }
  return winner?.s;
}

function foldSuggested(lines: SuggestionLine[]): SuggestedEntry[] {
  return groupSuggestionPairs(lines, (line) => line.s)
    .map((pair) => suggestionPair(pair[0].s, (matches) => newest(pair, matches)));
}

/** the same message, whatever order its fields come in (a window that read it back may have reordered them) */
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
const same = (a: KeptMessage, b: KeptMessage) => canon(a) === canon(b);

/** The shared folder refused a line: full, or out of reach with the text of what was thrown (#1646). */
function notShared(error: unknown) {
  if ((error as { code?: string } | null)?.code === 'ENOSPC') {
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
    return { kind: 'failed', message: 'The disk is full', reason: 'diskFull' };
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
        } catch {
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
  } catch {
    return;
  }
  for (const name of names) {
    if (!FILE.test(name)) continue;
    try {
      readChanged(shared, sizes, name, each);
    } catch {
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

export function conversationLog(o: ConversationLogOptions): Required<ConversationStore> & { close(): void } {
  const clock = o.clock ?? (() => new Date().toISOString());
  const limit = o.segmentBytes ?? 1_000_000;
  /** what has been read of each file: its size, so an unchanged file is not opened again (shared, and this PC's local copy) */
  const seen = new Map<string, number>(); const seenLocal = new Map<string, number>();
  /** every line read, once each (`pc.seq`): only its id is kept, so the other people's messages are not held in memory */
  const ids = new Set<string>();
  /** person → conversation → message id → its newest line; only the person signed in (`heldFor`) has any */
  const byPerson = new Map<string, Map<string, Map<string, MessageLine>>>();
  const suggestionLines: SuggestionLines = new Map();
  let heldFor: string | undefined;
  let peerChanged = false;
  const watchers = new Set<() => void>();
  let seq = -1; let file = 0;
  /** the highest number in this PC's own lines, read or just written: a failed save never goes below it (#759) */
  let highestOwn = -1;

  const own = (n: number) => `talk-${o.installId}-${n}.jsonl`;
  const take = (l: Line) => {
    const id = `${l.pc}.${l.seq}`; if (ids.has(id)) return false;
    ids.add(id);
    if (l.pc === o.installId) {
      highestOwn = Math.max(highestOwn, l.seq);
      seq = Math.max(seq, l.seq);
    }
    if (l.by !== heldFor) return false;
    if ('s' in l) return takeSuggestion(suggestionLines, l);
    let convs = byPerson.get(l.by); if (!convs) byPerson.set(l.by, (convs = new Map()));
    let msgs = convs.get(l.key); if (!msgs) convs.set(l.key, (msgs = new Map()));
    const cur = msgs.get(l.m.id); if (!cur || later(l, cur)) { msgs.set(l.m.id, l); return true; }
    return false;
  };
  // Read around a failed append whose partial tail could not be cut off yet.
  const ownCopy = { size: (name: string) => o.local.size(name), read: (name: string) => readOwn(o.local, name) };
  const refresh = () => {
    const me = o.user();
    // another person signed in: everything is read again for them (it is rare, and only their lines are kept)
    if (me !== heldFor) {
      ids.clear();
      byPerson.clear();
      suggestionLines.clear();
      seen.clear();
      seenLocal.clear();
      peerChanged = false;
      heldFor = me;
    }
    // this PC's own files first: lines the sync lost are put back from the local copy
    for (const name of o.local.list()) { const m = FILE.exec(name); if (m && m[1] === o.installId) { healOwn(o.shared, o.local, name); file = Math.max(file, +m[2]); } }
    readPeers(o.shared, seen, (line) => {
      // A load or a no-op save can see a peer's lines before the watcher polls.
      if (take(line) && watchers.size) peerChanged = true;
    });
    // and what only the local copy holds (the shared folder could not be read)
    // (without a failed save's lines that cannot be cut off yet: they would count as saved and not be saved again)
    for (const name of o.local.list()) {
      const m = FILE.exec(name);
      if (m && m[1] === o.installId) readChanged(ownCopy, seenLocal, name, take);
    }
  };
  const save = (key: string, fresh: (person: string) => ({ m: KeptMessage } | { s: SuggestedEntry })[]) => {
    const before = seq;
    try {
      refresh();
      const by = o.user();
      const payloads = fresh(by);
      if (!payloads.length) return ok(undefined);
      const at = clock();
      const out = payloads.map((payload): Line => ({ v: 1, pc: o.installId, seq: ++seq, at, by, key, ...payload }));
      const text = out.map((line) => JSON.stringify(line)).join('\n') + '\n';
      const size = o.local.size(own(file));
      if (size > 0 && size + text.length > limit) file++;
      // The PC copy is kept even when the shared folder refuses the write.
      const name = own(file);
      const refused = appendOwn(o.shared, o.local, name, text, true);
      for (const line of out) take(line);
      seenLocal.set(name, o.local.size(name));
      if (refused) return { ...notShared(refused), keptLocally: true as const };
      seen.set(name, o.shared.size(name));
      return ok(undefined);
    } catch (error) {
      // Reuse numbers unless a failed tail still holds them, and never go below numbers already read (#126, #759).
      if (!holdsFailedAppend(o.local, own(file))) seq = Math.max(before, highestOwn);
      return fail(copyNotWritten(error));
    }
  };

  return {
    async load() {
      return loaded(refresh, () => messageThreads(byPerson.get(o.user())));
    },
    async loadSuggested() {
      return loaded(refresh, () => Object.fromEntries(
        Array.from(suggestionLines.get(o.user()) ?? [], ([key, lines]) => [key, foldSuggested(lines)]),
      ));
    },
    async save(key, messages) {
      return save(key, (person) => {
        const have = byPerson.get(person)?.get(key);
        return freshMessages(messages, have);
      });
    },
    async saveSuggested(key, entry) {
      const suggestion = decodeSuggested(entry);
      if (!suggestion) return fail({ kind: 'failed', message: 'The conversation suggestion could not be read.' });
      return save(key, () => [{ s: suggestion }]);
    },
    ...watchLog(watchers, () => {
      refresh();
      const changed = peerChanged;
      peerChanged = false;
      return changed;
    }, o.pollMs ?? 5000),
  };
}
