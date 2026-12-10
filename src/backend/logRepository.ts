/**
 * The app's storage, kept as change files in a folder that a sync client (OneDrive) carries between PCs.
 *
 *   shared folder   changes-<install id>-<deal id or _>-<number>.jsonl
 *                       An installed copy appends to its own files and reads everyone's. Each deal has its own files, so a
 *                       deal nobody is working on is never synced again; `_` holds the deals themselves and the list of them.
 *                       A file that reaches the size limit is left as it is and the next number is started, so the file
 *                       that changes on each save, and has to be carried by the sync client, stays small.
 *   local folder    install.json    this copy's random id, and the shared folder it is for (another folder, another id)
 *                   changes-…       a full copy of each of its own change files, outside the synced folder
 *                   ops.json        the local undo journal (ops-<id>.json, one for each shared folder)
 *
 * No file is ever written by two PCs, so the sync client has nothing to reconcile. A file that turns up twice (a cloned
 * install, a restored folder, a conflict copy) is read like any other: lines are told apart by what they say, not by
 * the file they are in. How lines become records is in changeLog.ts.
 */
import { control } from '../control';
import type { Repository, Transaction, Loaded, Version, SyncState, Recovered, Write, Delete, Seen } from '../ports';
import {
  CURRENT_SCHEMA, CLASH_KINDS, schemaOf, type AuditEntry, type ClashKind, type Operation, type RecordKind,
} from '../domain/model';
import { errorText, failedAs, ok, fail, versionsOpen, type Result, type Failure } from '../domain/result';
import { Combined, isLine, recKey, type Line, type RecChange, type RecState } from './changeLog';
import { lineSchema, type Ver } from './changeLines';
import { wholeLines } from './ownFile';
import { LocalChanges } from './localChanges';
import { Journal } from './operationJournal';
import { CHANGED, full, NEWER } from './repositoryFailures';
import { loadedSingleHead, recordChangeForWrite } from './logRepositoryRecords';
import { recoveredWriteClashes } from './recoveredWrite';
import {
  changedOnto, recoveredDeal, recoveredId, recoveredIds, remap, removedFields, type Had,
} from '../domain/recovered';

import type { Folder } from './folder';
import { noted } from '../ports/errorNotes';
import { expected, whenSettled } from '../domain/errors';
export type { Folder } from './folder';

/** a held change made this long ago whose base has still not come is taken as lost: the day after which a wait no
 * longer lights the avatar */
const STUCK_AFTER = 24 * 60 * 60_000;
/** and it must have been held in this run of the app this long, for what is still syncing to arrive */
const SETTLE_FIRST = 15 * 60_000;
/** why a deal cannot be deleted while changes to it are still to arrive */
const WAITING_DELETE = 'Changes to this deal from another PC are still arriving. Delete it once they have.';
/** why a change to a deal that has been deleted is not written: it would go with the deal, unseen */
export const DEAL_DELETED = 'This deal has been deleted. Make the change in its recovered copy.';
export const DEAL_GONE = 'This deal has been deleted.';

export interface LogRepositoryOptions {
  shared: Folder; local: Folder;
  /** this PC's name as the others will see it beside its changes */
  label: string;
  /** the person at this PC, for changes that carry no history entry of their own */
  user: () => string;
  clock?: () => string;
  newId?: () => string;
  /** a change file this big is finished with and the next one started (default 1 MB) */
  segmentBytes?: number;
  /**
   * Who this install belongs to: the machine's own id and the Windows user (the shell gives `MachineGuid` and the user's SID).
   * Kept beside the install id; when it differs at start, the folder was copied from another PC and a new install id is taken.
   */
  machine?: () => string;
  /**
   * The shared folder, as the shell names it. Kept beside the install id; when it differs at start, a person has connected
   * another folder, and this PC starts there as a new install: nothing it kept for the last folder (its copies of its own
   * files, its undo journal) is put into the new one.
   */
  place?: string;
  /** override the local directory for the undo journal */
  journal?: Pick<Folder, 'read' | 'write'>;
  /** whether this PC's files are in touch with the shared folder (OneDrive running, the folder reachable): the shell asks Windows */
  inTouch?: () => boolean | Promise<boolean>;
}

/** What install.json holds (see `LogRepository.install`). */
type Installed = { id?: string; machine?: string; place?: string; ids?: Record<string, string>; lastIds?: Record<string, string>; lost?: true };
const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isTexts = (v: unknown): v is Record<string, string> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(isText);
/**
 * install.json read whole, or what is still whole in it. A file that does not parse (cut off by a crash or a full
 * disk, or written over in part) is searched for each field it holds: a text field (`"id":"…"`) or a map of them
 * (`"ids":{…}`) that is whole is kept, the rest is left out. A field of the wrong shape is left out too.
 */
function readInstalled(text: string): { saved: Installed; damaged: boolean } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    expected(error, SyntaxError);
    raw = undefined;
  }
  const parsed = !!raw && typeof raw === 'object' && !Array.isArray(raw);
  const saved: Installed = {}; let damaged = !parsed;
  const field = (k: keyof Installed): unknown => {
    if (parsed) return (raw as Record<string, unknown>)[k];
    const m = new RegExp(`"${k}"\\s*:\\s*("(?:[^"\\\\\\n]|\\\\.)*"|\\{(?:"(?:[^"\\\\\\n]|\\\\.)*"|[^{}"])*\\})`).exec(text);   // the first, as a parse would see the top-level one: it is written first
    try {
      return m ? JSON.parse(m[1]) : undefined;
    } catch (error) {
      expected(error, SyntaxError);
      return undefined;
    }
  };
  for (const k of ['id', 'machine', 'place'] as const) { const v = field(k); if (isText(v)) saved[k] = v; else if (v !== undefined) damaged = true; }
  for (const k of ['ids', 'lastIds'] as const) { const v = field(k); if (isTexts(v)) saved[k] = v; else if (v !== undefined) damaged = true; }
  if (parsed ? (raw as Installed).lost === true : /"lost"\s*:\s*true/.test(text)) saved.lost = true;
  return { saved, damaged };
}
/** what this PC keeps about itself, and a spare copy of it (see `installed`) */
const INSTALL = 'install.json', SPARE = 'install.spare.json';
/** the install id in a change file's name (`changes-<id>-<deal>-<number>.jsonl`), or null */
const idOfFile = (name: string) => /^changes-(.+)-[A-Za-z0-9_]+-\d{4,}\.jsonl$/.exec(name)?.[1] ?? null;

/** A file's whole lines under an id (one cut off, or ended by healing a torn write, is passed over). */
function linesOf(text: string, id: string): { l: string; at: string }[] {
  return text.split('\n').flatMap((l) => {
    try {
      const x = JSON.parse(l);
      return isLine(x) && x.pc === id ? [{ l, at: x.at }] : [];
    } catch (error) {
      expected(error, SyntaxError);
      return [];
    }
  });
}

/** Whether a folder record (`place-<id>.json`) marks its id as left after a copy was found (#29). */
function leftIn(record: string | null): boolean {
  try {
    return JSON.parse(record ?? 'null')?.left === true;
  } catch (error) {
    expected(error, SyntaxError);
    return false;
  }
}

const CHANGE_FILE = /^changes-.+\.jsonl$/;
/** a change file's deal (or `_`), from its name; a name of any other shape (a sync client's conflict copy, say) is null */
const SCOPE = /^changes-.+-([A-Za-z0-9_]+)-(\d{4,})\.jsonl$/;
/**
 * Records that are only ever written with the deals, in `_`, which is read at start: the deals themselves, who has which deal
 * (members are indexed under `_`, so start-up reads them together) and the firm's checklist (it names no deal).
 */
/** the kinds of record kept in the change files (the undo journal's `op` is not) */
const KINDS: readonly RecordKind[] = [
  'deal', 'question', 'finding', 'tombstone', 'item', 'firmList', 'member', 'familyLink',
];
const ONLY_IN_DEALS: ReadonlySet<RecordKind> = new Set<RecordKind>(['deal', 'member', 'firmList']);
const bytes = (text: string) => new TextEncoder().encode(text).length;
/** the part of the files that holds the deals themselves and the list of them */
const GLOBAL = '_';

type HadRecord = (kind: RecordKind, id: string) => boolean;
type PreparedChange = Extract<ReturnType<LogRepository['toCopy']>, { ok: true }>['value'];

function revisionRefusal(id: string, expected: number, actual: number): Failure | undefined {
  if (expected !== actual) return { kind: 'conflict', message: CHANGED, recordId: id, expected, actual };
}

function expectedMemberSets({ expectsMembers }: Transaction) {
  return expectsMembers ? [expectsMembers].flat() : [];
}

function dealScopes(tx: Transaction, writes: Write[]): Set<string> {
  const deals = new Set(expectedMemberSets(tx).map(({ dealId }) => dealId));
  if (tx.index?.dealId) deals.add(tx.index.dealId);
  if (tx.purgeDeal) deals.add(tx.purgeDeal);
  for (const entry of tx.audit ?? []) {
    if (entry.dealId) deals.add(entry.dealId);
  }
  for (const write of writes) {
    const data = write.data as { dealId?: unknown } | null | undefined;
    if (typeof data?.dealId === 'string') deals.add(data.dealId);
  }
  return deals;
}

function hasSharedChanges(tx: Transaction, writes: Write[], deletes: Delete[]): boolean {
  return !!(writes.length || deletes.length || tx.audit?.length || tx.index || tx.purgeDeal || tx.reopen?.length);
}

function hasReadPreconditions(tx: Transaction): boolean {
  return !!(tx.expects?.length || tx.expectsMembers);
}

/** what a read or write is told when a deal's files are needed and the shared folder cannot be listed just now */
const UNREADABLE = {
  kind: 'unreachable', reason: 'punchlistFolder', message: 'The Punchlist folder cannot be read',
} as const;
/**
 * what they are told when the folder can be read but one of the files needed cannot be opened just now (a sync client holding
 * it): not "unreachable", which the Store treats as offline, since nothing is wrong with the connection
 */
const LOCKED = { kind: 'failed' as const, message: 'Part of the Punchlist folder can’t be opened just now. Try again in a moment.' };
/** The folder could not be listed: the failure that says so, with the text of what was thrown (#1646). */
const unreadable = (error: unknown): Failure => ({
  ...UNREADABLE,
  message: `${UNREADABLE.message}: ${errorText(error)}`,
});
// Reported verbatim to the caller (an Undo's refusal, say), so they name no record id: the failure carries it as
// `recordId`.
// A held draft's notice tells this refusal apart by its type (`versionsOpen`), not by its words.
const TWO_VERSIONS = 'Another PC changed this at the same time, and nobody has chosen between the two versions yet, so nothing was changed';
/**
 * Is this a kind whose versions a person is asked to choose between? Only those refuse a write while the choice is open.
 * A deletion note or a person's own list of deals can have two versions too (a record deleted on two PCs writes two
 * notes), but the catalog offers no choice between them, so refusing would shut the record for good: a deleted
 * record could
 * never be restored, and a delete beside an edit could never be chosen between. A write to such a kind is
 * taken when the writer had seen every version there is (`seen` on the write); it is based on all of them, so it
 * replaces them all, on every PC. One that had not seen them all is refused as a conflict, to be read again first.
 */
const asksAPerson = (kind: RecordKind) => (CLASH_KINDS as readonly string[]).includes(kind);

/** Report the heads from the refreshed write/delete guard (#1739). */
function refusedHeads(change: Pick<Write, 'kind' | 'id' | 'resolves' | 'seen'>, versions: Version[]): Failure | null {
  const versionConflict = { recordId: change.id, versions };
  const needsChoice = asksAPerson(change.kind);
  const seen = needsChoice ? change.resolves : change.seen;
  if (needsChoice && !seen) return versionsOpen(TWO_VERSIONS, versionConflict);
  if (versions.some(({ id }) => !seen?.includes(id))) {
    return { kind: 'conflict', message: CHANGED, recordId: change.id, versionConflict };
  }
  return null;
}
/** what a person is told when this install's folder turns out to have been copied from another PC */
export const COPIED = 'This copy of Punchlist was copied from another PC, which is also using it. Restart Punchlist here to carry on: it will start under a name of its own.';

export class LogRepository implements Repository {
  private changes: LocalChanges;
  readonly id: string;
  /** the start-up settle of the journal, while it waits for the journal to open (see the constructor) */
  private settle: (() => void) | null = null;
  private settleNow() { if (this.settle && this.ops.readable()) { const f = this.settle; this.settle = null; f(); } }
  /** set when another install is found writing under this one's id: nothing more is written until the app is started again */
  private cloned = false;
  /** the id this install had before it took a new one in the same folder (a copy found): its journal was carried over, and its lines may settle entries in it */
  private previous: string | null = null;
  /**
   * For each shared folder where this install took a new id (a copy found), the id it had there before. Kept in install.json
   * until the new id is used in that folder, whenever that is, and after: so the undo journal goes with it however the PC
   * gets back to the folder (a change of folder first, a failed start), and lines under the last id still settle its entries.
   */
  private lastIds: Record<string, string> = {};
  /** set once what this PC kept about itself was lost: the ids it had in other folders may be gone with it, so each is looked for in its own change files there */
  private lost = false;
  /** every line this install has written, as text, from its own copy: a line under its id that is not here was written by another install */
  private ownLines = new Set<string>();
  /** per deal (or `_`): the number of the file this copy is appending to, and that file's size */
  private segment = new Map<string, { n: number; size: number }>();
  private view = new Combined();
  private seq = 0;
  private read = new Map<string, number>();                 // file name → how much of it has been taken in
  private ops: Journal;
  private clock: () => string;
  private watchers = new Set<(change: { kind: RecordKind | 'sync'; id: string }) => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastSync = '';
  private outSince: string | null = null;                   // when this PC's files were found out of touch with the shared folder, while they still are (kept in touch.json, so a restart does not reset it)

  /** this PC's install id in each shared folder it has used, so going back to one carries on under the id it had there */
  private ids: Record<string, string> = {};

  /**
   * Start-up reads the deals first and each deal's files in the background; an opened deal jumps the queue (decisions:
   * Storage). The deals and the list of them (`_`), and any file whose deal its name does not tell, are read before the
   * constructor returns. Each deal's files are then read one deal at a time, between other work. A deal asked for before
   * its turn (loaded by a command, read by a check, written to) is read at once, so nothing is judged or shown from
   * a deal only partly read.
   */
  private readScopes = new Set<string>();
  /** deals whose files have not been read yet, in the order they will be */
  private pending: string[] = [];
  /** set once every deal has been read: from then on every file is read as it changes */
  private allRead = false;
  private stepTimer: ReturnType<typeof setTimeout> | null = null;
  /** background reads that failed in a row (see nextStep) */
  private misses = 0;
  private whenAllRead: Promise<void>; private doneReading!: () => void;

  constructor(private o: LogRepositoryOptions) {
    this.clock = o.clock ?? (() => new Date().toISOString());
    this.whenAllRead = new Promise((r) => { this.doneReading = r; });
    const { saved, lost, texts } = this.installed();
    let id = saved.id ?? ''; const machine = saved.machine; let copied = false;
    this.ids = { ...(saved.place && id ? { [saved.place]: id } : {}), ...(saved.ids ?? {}) };
    const here = o.machine?.();
    this.lastIds = { ...(saved.lastIds ?? {}) }; this.lost = lost || !!saved.lost;
    // a folder copied to another PC, or to another Windows user, is a new install: it must not write under the first one's ids.
    // The id it had in each folder is kept, so its undo journal there is taken over by the new id.
    // A folder's id that never got its journal (it was taken when a copy was found, and the PC was copied again before it went
    // back there) leaves the id before it in place, whose journal still holds that folder's Undo.
    if (here && machine && machine !== here) {
      const j = o.journal ?? o.local;
      for (const [p, i] of Object.entries(this.ids)) if (!this.lastIds[p] || j.read(`ops-${i}.json`) != null) this.lastIds[p] = i;
      id = ''; this.ids = {}; copied = true; this.lost = false;           // a new install: what it finds is the first PC's
    }
    // another shared folder: this PC's id there (a new one the first time), so what it wrote in the last folder stays out of this one
    if (id && o.place && saved.place && saved.place !== o.place) id = this.ids[o.place] ?? '';
    // No id known for this folder, and what this PC kept about itself lost, now or before: the id its own change files
    // there give, so it carries on under it with its undo journal
    if (!id && !copied && this.lost) id = this.ownId(saved) ?? '';
    if (!id) id = (o.newId ?? (() => globalThis.crypto.randomUUID()))();
    this.id = id; if (o.place) this.ids[o.place] = id;
    // The undo journal (with its interrupted actions and the saves still to be written) goes with the install to its new id in
    // this folder: copied before install.json is written, and only if the new id has none yet, so a start that fails here has
    // changed nothing and the next one does it again. No app on this PC is writing the last id's journal by now.
    const carry = o.place ? this.lastIds[o.place] : undefined;
    if (carry && carry !== id) {
      const j = o.journal ?? o.local;
      if (j.read(`ops-${id}.json`) == null) { const text = j.read(`ops-${carry}.json`); if (text != null) j.write(`ops-${id}.json`, text); }
      this.previous = carry;
      this.keepPlaceRecord(carry, true);
    }
    const now = this.install(id);
    this.keepPlaceRecord(id);
    this.keepInstall(JSON.stringify(now), texts);
    this.changes = new LocalChanges(o.local, id);
    this.ownLines = new Set(this.changes.ownLines(id));
    this.seq = this.changes.seq;
    // the number of its last line, from its own copy of every deal's files: a change written before a deal is read must not
    // reuse a number. A line starts {"v":1,"schema":…,"pc":"<id>","seq":N, so the first "seq" in it is the line's own
    for (const l of this.ownLines) { const m = /"seq":(\d+)/.exec(l); if (m) this.seq = Math.max(this.seq, Number(m[1])); }
    // The undo journal speaks of one folder's records: undone in another folder, it would write them there. The host
    // (which names its shared folder) each folder's install id has a journal file of its own, so a change of folder moves
    // nothing, and no step of one can lose Undo.
    this.ops = new Journal(o.journal ?? o.local, this.clock, o.place ? `ops-${id}.json` : 'ops.json');
    if (o.inTouch)
      try {
        const t = JSON.parse(o.local.read('touch.json') ?? '{}');
        if (typeof t?.outSince === 'string') this.outSince = t.outSince;
      } catch (error) {
        noted(error, 'reading touch.json'); /* in touch, as far as is known */
      }
    this.restore();
    // The journal entries left pending by the last run whose change is in this PC's own copy: the action was cut off after its
    // line was written and before its entry was settled (the line is put back in the shared folder from that copy just above).
    // Each is marked succeeded, so it is not offered for a Retry that would do it twice. Read from the copy kept here,
    // not the shared files, since a deal's files are read only later, in the background.
    // A journal that cannot be read just now (another program holding it) is settled at its first good read instead, before
    // anything reads or writes an entry, so the Store never takes such an entry for interrupted.
    const settle = () => this.settleWrittenOperations();
    if (this.ops.readable()) settle(); else this.settle = settle;
    // where each of its own files has got to
    const own = `changes-${id}-`;
    for (const name of o.shared.list()) {
      const m = name.startsWith(own) ? /^([A-Za-z0-9_]+)-(\d+)\.jsonl$/.exec(name.slice(own.length)) : null;
      if (!m) continue;                                                           // anything else (a copy left by a sync conflict, say) is read but never appended to
      const n = Number(m[2]); const cur = this.segment.get(m[1]); if (!cur || n > cur.n) this.segment.set(m[1], { n, size: Math.max(0, o.shared.size(name)) });
    }
    // the deals and the list of them are read now (a file of them that will not open is tried again, and meanwhile reads and
    // changes are refused rather than going by part of the list); each deal's own files follow in the background
    this.refresh(false);
    this.readScope(GLOBAL);
    // except a file under this PC's own id that is not as it was kept here: another PC copied from this one may be writing in
    // it, and that must be found before this one writes anything. One that matches its copy holds nothing new.
    try {
      for (const n of o.shared.list())
        if (
          n.startsWith(own) &&
          CHANGE_FILE.test(n) &&
          !this.isRead(this.scopeOf(n)) &&
          o.shared.size(n) !== o.local.size(n)
        )
          this.readFiles([n], new Set());
    } catch (error) {
      noted(error, 'looking at the shared changes'); /* looked at again when the deal is read */
    }
    this.lastSync = JSON.stringify(this.syncNow());
    this.nextStep();
  }

  /**
   * The deal a change file belongs to, from its name: `_` for the deals themselves, and for a name that does not say for sure.
   * A sync client's copy of a file gets a suffix (`…-d1-0001-LAPTOP-2024.jsonl`); a name with the deal and number shape twice
   * could be either, so it is read with the deals at start rather than taken for a deal of its own.
   */
  private scopeOf(name: string): string {
    const m = SCOPE.exec(name); if (!m) return GLOBAL;
    const pc = name.slice('changes-'.length, name.length - `-${m[1]}-${m[2]}.jsonl`.length);
    return /-[A-Za-z0-9_]+-\d{4}$/.test(pc) ? GLOBAL : m[1];       // (an install id ends in 12 characters, never in a number of 4)
  }
  private isRead(scope: string) { return this.allRead || this.readScopes.has(scope); }
  /** Read one deal's files in the background, then the next, until every deal has been read. */
  private nextStep() {
    if (this.stepTimer || this.closed) return;
    if (!this.pending.length) { this.finishReading(); return; }
    this.stepTimer = setTimeout(() => {
      this.stepTimer = null; if (this.closed) return;
      const scope = this.pending[0];
      // A deal that cannot be read just now (the folder cannot be listed, or one of its files will not open) goes to the back
      // and the next is read. Once every deal left has failed in a row, they are tried again on the next look (the watch, or
      // a read that needs one), not in a busy loop.
      if (scope !== undefined && !this.readScope(scope)) {
        this.pending = [...this.pending.filter((x) => x !== scope), scope];
        if (++this.misses >= this.pending.length) { this.misses = 0; return; }
      } else this.misses = 0;
      if (this.watchers.size) this.tellSync();                          // a clash in that deal shows as soon as it is read
      this.nextStep();
    }, 0);
    (this.stepTimer as { unref?: () => void }).unref?.();
  }
  private finishReading() {
    if (this.allRead) return;
    this.allRead = true; this.pending = [];
    const released = this.letGoStuck();                                // a line is judged once the deals it touches are read (see judged)
    this.doneReading();
    this.tell(released);
    if (this.watchers.size) this.tellSync();
  }
  private tell(keys: Iterable<string>) { for (const k of keys) { const i = k.indexOf('/'); for (const w of this.watchers) w({ kind: k.slice(0, i) as RecordKind, id: k.slice(i + 1) }); } }
  /**
   * Read a deal's files now, ahead of its turn; false when the shared folder cannot be listed, and the deal stays unread. The
   * deal's own records are not announced, since every way of reading them comes here first; a record read before (a deal, the
   * list of them, a record of a deal already read) that changes with it is, so the Store takes in the new version. That
   * happens when a change was held back because part of it was built on this deal's lines (a deal's edit that also changes
   * its checklist items, say).
   */
  private readScope(scope: string, names?: string[]): boolean {
    if (this.isRead(scope)) return true;
    // the deals' own files come first: a sync client's copy of a deal's file whose name does not say its deal is read with them
    if (scope !== GLOBAL && !this.readScope(GLOBAL, names)) return false;
    let mine: string[];
    try {
      mine = (names ?? this.o.shared.list()).filter((n) => CHANGE_FILE.test(n) && this.scopeOf(n) === scope);
    } catch (error) {
      this.miss = unreadable(error);
      return false;
    }
    const changed = new Set<string>(); const whole = this.readFiles(mine, changed);
    if (!whole) this.miss = LOCKED;
    // A file that cannot be opened leaves the deal unread. Refuse the read or write rather than use partial data.
    // The files that did open
    // are kept, so a later try opens only the rest. There is no giving up: a deal read without one of its files would show
    // as complete when it is not, and a change made to it then could clash or repeat a question's number.
    if (!whole) { this.tellEarlier(changed, scope); return false; }
    this.readScopes.add(scope); this.pending = this.pending.filter((s) => s !== scope);
    this.tellEarlier(changed, scope);
    return true;
  }
  /** why the last read of a deal failed: the folder could not be listed, or one of its files would not open */
  private miss: Failure = UNREADABLE;
  /** announce the records, among those a deal's files changed, that were read before the deal (see readScope) */
  private tellEarlier(changed: Set<string>, scope: string) {
    this.tell([...changed].filter((k) => {
      const i = k.indexOf('/'); const kind = k.slice(0, i) as RecordKind;
      return ONLY_IN_DEALS.has(kind) || this.dealsOfRecord(kind, k.slice(i + 1)).some((d) => this.scopeName(d) !== scope && this.isRead(this.scopeName(d)));
    }));
  }
  /** Read every deal not read yet, now: for a caller that needs them all (a record whose deal is not known, say). False when the folder cannot be listed or a file will not open (`miss` says which). */
  private readAll(): boolean {
    if (this.allRead) return true;
    let names: string[];
    try {
      names = this.o.shared.list();
    } catch (error) {
      this.miss = unreadable(error);
      return false;
    }
    if (this.stepTimer) { clearTimeout(this.stepTimer); this.stepTimer = null; }
    for (const n of names) { const s = this.scopeOf(n); if (CHANGE_FILE.test(n) && !this.isRead(s) && !this.pending.includes(s)) this.pending.push(s); }
    // one that cannot be read ends this: the call fails anyway, and the others are read in the background meanwhile
    let all = true; for (const scope of [...this.pending]) if (!this.readScope(scope, names)) { all = false; break; }
    if (!all) { this.nextStep(); return false; }                        // a deal with a file that would not open: tried again in the background
    this.finishReading();
    return true;
  }
  /** The deals a record is in, as far as what has been read tells: its own `dealId`, and the deals that list it. */
  private dealsOfRecord(kind: RecordKind, id: string): string[] {
    const out = new Set(this.view.dealsOf(kind, id));
    for (const h of this.view.state(kind, id).heads) { const d = (h.data as { dealId?: unknown } | undefined)?.dealId; if (typeof d === 'string') out.add(d); }
    return [...out];
  }
  /**
   * Make sure a record is read in full before it is looked at: its deal's files are read now if they have not been. A record
   * not found at all may be in a deal not read yet, so every deal is read. False when the folder cannot be listed or a file will not open.
   */
  private readFor(kind: RecordKind, id: string): boolean {
    if (this.allRead) return true;
    if (ONLY_IN_DEALS.has(kind)) return this.readScope(GLOBAL);
    const deals = this.dealsOfRecord(kind, id);
    if (!this.view.state(kind, id).heads.length && !deals.length) return this.readAll();
    return deals.every((d) => this.readScope(this.scopeName(d)));
  }
  /** the file scope a deal's changes are written under (as `commit` names it): an id that cannot go in a file name is kept in `_` */
  private scopeName(dealId: string) { return /^[A-Za-z0-9][A-Za-z0-9_]*$/.test(dealId) ? dealId : GLOBAL; }

  /**
   * What this PC kept about itself: install.json, or its spare copy (install.spare.json, written just before it, so
   * one of the two is whole whatever moment a crash or a full disk cuts a write off). A file that will not open just now,
   * with no whole spare, fails the start, which is tried again, rather than being taken for a new install. A damaged file is
   * kept aside as it was (`install.damaged-<when>.json`) before it is written again, and the start fails while no copy can
   * be kept; with neither file whole, what is whole in each is read, and `lost` is set: an id that is then not known for
   * this shared folder is looked for in this PC's own change files (`ownId`, in the constructor).
   */
  private installed(): { saved: Installed; lost: boolean; texts: (string | null)[] } {
    const o = this.o; const texts: (string | null)[] = []; let refused: unknown = null;
    const read = [INSTALL, SPARE].map((name) => {
      let text: string | null = null; try { text = o.local.read(name); } catch (e) { refused ??= e; texts.push(undefined as never); return null; }
      texts.push(text); return text == null ? null : { name, text, ...readInstalled(text) };
    });
    const whole = read.find((r) => r && !r.damaged);
    if (!whole && refused) throw refused;                               // will not open just now: nothing is taken for lost
    // kept aside before it is written over; a damaged spare of a whole install.json that cannot be kept just now (a full disk)
    // does not hold up the start, since install.json holds all of it (the spare is written first, so it is never behind)
    for (const r of read) {
      if (!r?.damaged) continue;
      try {
        this.keepAside(r.name, r.text);
      } catch (e) {
        if (r.name !== SPARE || whole?.name !== INSTALL) throw e;
      }
    }
    if (whole) return { saved: whole.saved, lost: false, texts };
    // neither there, or nothing whole in either and no change files kept here (cut off at the very first write): a new install
    const kept = () => { try { return o.local.list().some((n) => CHANGE_FILE.test(n)); }
    catch (error) { noted(error, 'listing the local change files'); return true; } };
    if (!read.some((r) => r && Object.keys(r.saved).length) && !kept()) return { saved: {}, lost: false, texts };
    // neither is whole: what is whole in one of them, install.json first, so that its ids and folders are never mixed with
    // the other's (which may be a write behind); the machine, the same in both, from either
    const [main, spare] = read; const one = main && (main.saved.id || main.saved.ids) ? main : (spare ?? main);
    const saved: Installed = { ...one?.saved }; saved.machine ??= main?.saved.machine ?? spare?.saved.machine;
    if (!saved.machine) delete saved.machine;
    // an id whose folder was lost with the damage may be another folder's: it is not taken for this one's
    if (o.place && !saved.place) delete saved.id;
    // this folder's id as the map of them still gives it, when the one at the top was lost
    if (o.place && !saved.id && saved.ids?.[o.place]) { saved.id = saved.ids[o.place]; saved.place = o.place; }
    return { saved, lost: true, texts };
  }
  /** Keep a damaged file's text aside before it is written again, once: a start tried again does not keep another copy. Throws when it cannot be kept. */
  private keepAside(name: string, text: string) {
    const o = this.o; if (!text.trim()) return;                        // an empty file has nothing in it to keep
    const base = name.replace(/\.json$/, '');
    if (o.local.list().some((n) => n.startsWith(`${base}.damaged-`) && o.local.read(n) === text)) return;
    const stem = `${base}.damaged-${this.clock().replace(/[:.]/g, '-')}`;
    let file = `${stem}.json`; for (let n = 2; o.local.read(file) != null; n++) file = `${stem}-${n}.json`;
    o.local.write(file, text);
  }
  /** Write what install.json holds: its spare first, so that one of the two is whole whenever a write is cut off. */
  private keepInstall(text: string, was: (string | null)[] = []) {
    // with install.json as it should be, a spare that cannot be written just now (held by a virus scanner) is written next time
    if (was[1] !== text) { try { this.o.local.write(SPARE, text); } catch (e) { if (was[0] !== text) throw e; } }
    if (was[0] !== text) this.o.local.write(INSTALL, text);
  }
  /**
   * This PC's id in this shared folder, from its own change files, when what it kept about itself is lost. An id is
   * taken only when it is recorded for this folder (`place-<id>.json`, which names its folder), with a copy
   * kept here of every file it has in the folder, and no whole line there under that id that the copies here do not hold:
   * its lines are written here first, so such a line is another PC writing under that id (this local folder was copied from
   * it). An id it is known to use in another folder, or to have left behind in one, is passed over. Of several, the one
   * that wrote here last.
   */
  private ownId(saved: Installed): string | null {
    const o = this.o;
    const not = new Set([...Object.entries(saved.ids ?? {}).filter(([p]) => p !== o.place).map(([, i]) => i), ...Object.values(saved.lastIds ?? {}), ...(saved.place && saved.place !== o.place && saved.id ? [saved.id] : [])]);
    // with a named folder, only an id recorded for it (place-<id>.json): its files and lines cannot tell a copy of the folder from it
    const mine = (i: string) => {
      if (!o.place) return true;
      try {
        return JSON.parse(o.local.read(`place-${i}.json`) ?? 'null')?.place === o.place;
      } catch (error) {
        noted(error, 'reading a place note');
        return false;
      }
    };
    const kept = new Map<string, string[]>(); for (const n of o.local.list()) { const i = idOfFile(n); if (i && !not.has(i)) kept.set(i, [...(kept.get(i) ?? []), n]); }
    for (const i of [...kept.keys()]) if (!mine(i)) kept.delete(i);
    if (!kept.size) return null;
    const there = new Map<string, string[]>(); for (const n of o.shared.list()) { const i = idOfFile(n); if (i && kept.has(i)) there.set(i, [...(there.get(i) ?? []), n]); }
    const found: [string, string][] = [];
    for (const [i, names] of kept) {
      const shared = there.get(i) ?? [];
      if (!shared.length) {
        if (this.placedOnThisMachine(i)) found.push([i, this.latestKeptAt(names, i)]);
        continue;
      }
      if (shared.some((n) => !names.includes(n))) continue;
      let here = '', ahead = false;
      for (const n of names) {
        if (!shared.includes(n)) continue;
        const held = new Set(linesOf(o.local.read(n) ?? '', i).map((x) => x.l));
        // will not open just now: the start fails, and is tried again
        const theirs = linesOf(o.shared.read(n) ?? '', i);
        if (theirs.some((x) => !held.has(x.l))) ahead = true;
        for (const x of theirs) if (x.at > here) here = x.at;
      }
      if (!ahead) found.push([i, here]);
    }
    return found.sort((a, b) => (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0))[0]?.[0] ?? null;
  }

  /**
   * An id with no file left in the shared folder (#29): nothing there can tell a copy of this local folder from
   * this PC, so it is taken only when its folder record names this machine and Windows user. A copy on another PC
   * takes a new id.
   */
  private placedOnThisMachine(id: string): boolean {
    const here = this.o.machine?.();
    if (!this.o.place || !here) return false;
    try {
      const record = this.o.local.read(`place-${id}.json`);
      return JSON.parse(record ?? 'null')?.machine === here && !leftIn(record);
    } catch (error) {
      noted(error, 'reading a place note');
      return false;
    }
  }

  /**
   * Which folder an id is for, kept apart from install.json, so an id found again after install.json is lost is only
   * ever taken in its own folder: a copy of the folder holds the same files under it. Its machine is kept too, so an id
   * with no file left in the shared folder can still be taken back on this PC (#29). An id left after a copy was found
   * is marked, and the mark is never dropped, so it is never taken back that way: the copy may still be writing under
   * it. Tried again at each start until it is there (the left id while it is the last id in this folder).
   */
  private keepPlaceRecord(id: string, left = false) {
    const here = this.o.machine?.();
    if (!this.o.place) return;
    try {
      const name = `place-${id}.json`;
      const kept = this.o.local.read(name);
      const machine = here ? { machine: here } : {};
      const mark = left || leftIn(kept) ? { left: true } : {};
      const record = JSON.stringify({ place: this.o.place, ...machine, ...mark });
      if (kept !== record) this.o.local.write(name, record);
    } catch (error) { noted(error, 'saving a place note'); /* the next start */ }
  }

  /** When an id last wrote, from the copies of its files kept here (#29). */
  private latestKeptAt(names: string[], id: string): string {
    let latest = '';
    for (const name of names) {
      for (const { at } of linesOf(this.o.local.read(name) ?? '', id)) if (at > latest) latest = at;
    }
    return latest;
  }

  /** What install.json holds: the current id, whose machine it is, its shared folder, the id used in each folder, and the last id in each folder where it took a new one. */
  private install(id: string) {
    const here = this.o.machine?.();
    return { id, ...(here ? { machine: here } : {}), ...(this.o.place ? { place: this.o.place, ids: { ...this.ids, [this.o.place]: id } } : {}), ...(Object.keys(this.lastIds).length ? { lastIds: this.lastIds } : {}), ...(this.lost ? { lost: true as const } : {}) };
  }

  /** Settle only confirmed complete lines, including work carried from a previous install. */
  private settleWrittenOperations(): void {
    const pending = new Set(this.ops.pending());
    if (!pending.size) return;
    const written = new Set<string>();
    const previous = this.previous;
    const take = (raw: string, owner: string) => {
      let line: unknown;
      try {
        line = JSON.parse(raw);
      } catch (error) {
        expected(error, SyntaxError);
        return;
      }
      if (isLine(line) && line.pc === owner && line.op && pending.has(line.op)) written.add(line.op);
    };
    for (const raw of this.ownLines) take(raw, this.id);
    if (previous) {
      for (const raw of this.changes.ownLines(previous)) take(raw, previous);
      if (written.size < pending.size) try {
        for (const name of this.o.shared.list()) {
          if (!name.startsWith(`changes-${previous}-`) || !CHANGE_FILE.test(name)) continue;
          try {
            for (const raw of wholeLines(this.o.shared.read(name) ?? '')) take(raw, previous);
          } catch (error) {
            noted(error, 'reading a shared change file'); /* An unavailable file leaves its operations pending. */
          }
        }
      }
      catch (error) {
        noted(error, 'listing the shared changes');
        // An unavailable folder leaves its operations pending.
      }
    }
    this.ops.landed([...written]);
  }

  /**
   * If the synced copy of one of this PC's own files has lost lines (a restore, a rollback), put them back from the copy kept
   * here: this install's files, and those of an earlier id already in this folder (after a copied folder was found). A copy
   * kept for another shared folder is not in this one, so it is never put here.
   */
  private restore() {
    const own = `changes-${this.id}-`;
    let listed: string[];
    try {
      listed = this.o.local.list();
    } catch (error) {
      noted(error, 'listing the local change files');
      return;
    }
    // a file of an earlier id counts only when this shared folder holds it too
    const inThisFolder = (name: string) => {
      try {
        return this.o.shared.size(name) >= 0;
      } catch (error) {
        noted(error, 'measuring a shared change file');
        return false;
      }
    };
    const names = listed.filter((n) => CHANGE_FILE.test(n) && (n.startsWith(own) || inThisFolder(n)));
    for (const name of names) this.changes.heal(this.o.shared, name, true);
  }
  /**
   * A line under this install's id that this install never wrote: the folder it keeps its id in was copied, and another PC is
   * writing as this one. Nothing more is written here; the next start takes a new id, and the person is told.
   */
  private copiedHere() {
    if (this.cloned) return; this.cloned = true;
    // the next start takes the new id, and this one's undo journal with it
    if (this.o.place) this.lastIds[this.o.place] = this.id;
    this.keepPlaceRecord(this.id, true);
    try { this.keepInstall(JSON.stringify(this.install((this.o.newId ?? (() => globalThis.crypto.randomUUID()))()))); }
    catch (error) { noted(error, 'making the install id'); /* the check runs again at the next start */ }
  }
  /** Notify watchers of a write outside the Store, such as a finding from the first pass. */
  announce(kind: RecordKind, id: string) { for (const w of this.watchers) w({ kind, id }); }
  /** set by close: a change that arrives later (a check finishing after the shared folder was changed) is refused, not written */
  private closed = false;
  /** Stop: later changes are refused, and this resolves when every change already started has been written (or refused). */
  close(): Promise<void> { this.closed = true; this.watchers.clear(); if (this.timer) { clearInterval(this.timer); this.timer = null; } if (this.stepTimer) { clearTimeout(this.stepTimer); this.stepTimer = null; } this.doneReading(); return this.queue.then(() => undefined); }
  /** Resolves once every deal's files have been read (the deals themselves are read before the constructor returns), or on close. */
  ready(): Promise<void> { return this.whenAllRead; }

  /**
   * This PC's own files: when the synced copy of one has lost lines that the copy kept here holds (a sync client put back an older
   * copy, say), they are put back. Checked at every look at the shared folder and before every write, not only at start.
   * A file this run compared whole a moment ago, and that has not changed since, is not read again. A last line
   * with no line end is part of
   * a write that failed: it is ended, and read as damaged.
   */
  private healAll() {
    let own: string[] = [];
    try {
      own = this.o.local.list().filter((name) => name.startsWith(`changes-${this.id}-`) && CHANGE_FILE.test(name));
    } catch (error) { noted(error, 'listing the local change files'); return; }
    for (const name of own) this.changes.heal(this.o.shared, name);
  }

  /** Read what has arrived, reporting a failure when a scope required by the caller cannot be read. */
  private refresh(tell = true, requiredScope?: string): Failure | undefined {
    this.healAll(); this.lookAtTouch();
    const changed = new Set<string>();
    let names: string[];
    try { names = this.o.shared.list().filter((n) => CHANGE_FILE.test(n)); }
    catch (error) {
      if (tell) this.tellSync();
      return requiredScope === undefined ? undefined : unreadable(error);
    }
    // a deal not read yet waits its turn (a new one, from another PC, joins the queue); its files are read whole when it comes
    const now: string[] = [];
    this.listed = new Set(names.map((n) => this.scopeOf(n)));
    for (const name of names) { const s = this.scopeOf(name); if (this.isRead(s)) now.push(name); else if (!this.pending.includes(s)) this.pending.push(s); }
    const whole = this.readFiles(now, changed, true, requiredScope);
    for (const k of this.letGoStuck()) changed.add(k);
    if (!this.allRead) this.nextStep();
    if (tell) {
      this.tell(changed);
      this.tellSync();
    }
    return requiredScope !== undefined && !whole ? LOCKED : undefined;
  }
  /** Take in whatever these files hold that has not been taken in; the records changed are added to `changed`. */
  /** Returns false when a file in the required scope could not be read, or any file when no scope is specified. */
  private readFiles(names: string[], changed: Set<string>, writeReceipts = true, requiredScope?: string): boolean {
    let whole = true;
    const required = (name: string) => requiredScope === undefined || this.scopeOf(name) === requiredScope;
    for (const name of names) {
      let text: string | null = null;
      try {
        if (this.o.shared.size(name) === this.read.get(name)) continue;
        text = this.o.shared.read(name);
      } catch (error) {
        noted(error, 'reading a shared log file');
        if (required(name)) whole = false;
        continue;
      }
      if (text == null) continue;
      if (this.readChangeLines(text, changed, writeReceipts)) this.read.set(name, bytes(text));
      else if (required(name)) whole = false;
    }
    return whole;
  }

  private readChangeLines(text: string, changed: Set<string>, writeReceipts: boolean): boolean {
    let whole = true;
    // Incomplete lines stay outside the view. A damaged complete line is skipped.
    for (const raw of wholeLines(text)) {
      let line: unknown;
      try { line = JSON.parse(raw); } catch (error) { expected(error, SyntaxError); continue; }
      if (!isLine(line)) continue;
      const own = line.pc === this.id;
      if (own && !this.readOwnLine(line, raw, writeReceipts)) {
        whole = false;
        continue;
      }
      for (const key of this.view.add(line, own && this.ownLines.has(raw))) changed.add(key);
    }
    return whole;
  }

  private readOwnLine(line: Line, raw: string, writeReceipt: boolean): boolean {
    this.seq = Math.max(this.seq, line.seq);
    if (this.changes.sharedIsPending(raw)) {
      if (!this.changes.confirm(raw)) return false;
      this.ownLines.add(raw);
      if (line.op) this.ops.landed([line.op], writeReceipt);
    }
    if (!this.ownLines.has(raw)) this.copiedHere();
    return true;
  }
  /** when this run of the app first found each held line held, by its PC and number */
  private heldSince = new Map<string, number>();
  /**
   * Let go of the held lines that are stuck: the change was made more than a day ago and is still waiting here, so what it
   * was built on is lost (its PC's file put back to an older copy after that PC stopped being used, say), not slow. Each
   * is taken in as it is and stands beside the current version as a choice; the deal can be deleted again. A line
   * must also have been held here for a while in this run, so that a PC back after a week away first takes in what syncs.
   */
  private letGoStuck(): string[] {
    const held = this.view.waiting().filter(({ line }) => this.judged(line)); if (!held.length) { this.heldSince.clear(); return []; }
    const now = Date.parse(this.clock()); const key = (l: Line) => `${l.pc}:${l.seq}`; const still = new Set<string>();
    for (const { line } of held) { const k = key(line); still.add(k); if (!this.heldSince.has(k)) this.heldSince.set(k, now); }
    for (const k of [...this.heldSince.keys()]) if (!still.has(k)) this.heldSince.delete(k);
    // the change's age is read from the time its own PC wrote on it: a PC whose clock ran a day fast would have its changes let
    // go after the settle alone. Nothing is lost even then, since the change becomes a choice, so the plain reading is kept
    return this.view.release((l) => this.judged(l) && now - Date.parse(l.at) >= STUCK_AFTER && now - (this.heldSince.get(key(l)) ?? now) >= SETTLE_FIRST);
  }
  /**
   * Whether a held line can be judged: every deal it touches has been read. A deal not read yet may hold what the line was
   * built on, so until then it is neither reported as waiting nor let go. Judged line by line, so that a deal that cannot be
   * read just now holds up only the lines about it (a record's versions are in its deal's files or with the deals).
   */
  private judged(line: Line): boolean {
    if (this.allRead) return true;
    if (!this.isRead(GLOBAL)) return false;
    // a record whose deal is not known (a delete that names none) may be in any deal: every deal must be read first
    if (line.recs.some((r) => !ONLY_IN_DEALS.has(r.kind as RecordKind) && typeof (r.data as { dealId?: unknown } | undefined)?.dealId !== 'string' && !this.view.dealsOf(r.kind, r.id).length)) return false;
    // a deal with no files here yet has nothing to read: what the line waits for is not here, so it is waited for
    return this.view.dealsOfLine(line).every((d) => this.isRead(this.scopeName(d)) || !this.listed.has(this.scopeName(d)));
  }
  /** the deals (and `_`) that had files at the last look at the folder */
  private listed = new Set<string>();
  /** Tell whoever is watching when the sync state has changed. */
  private tellSync() { const now = JSON.stringify(this.syncNow()); if (now !== this.lastSync) { this.lastSync = now; for (const w of this.watchers) w({ kind: 'sync', id: '' }); } }
  /** Ask the shell whether this PC is in touch with the shared folder; an answer that comes later counts from the next look. */
  private lookAtTouch() {
    const take = (inTouch: boolean) => {
      const next = inTouch ? null : this.outSince ?? this.clock(); if (next === this.outSince) return;
      this.outSince = next; try { this.o.local.write('touch.json', JSON.stringify({ outSince: next })); }
      catch (error) { noted(error, 'saving touch.json'); /* kept for this run only */ }
    };
    try {
      const r = this.o.inTouch?.();
      if (typeof r === 'boolean') take(r);
      else void r?.then(take, (error) => noted(error, 'asking whether this PC is in touch'));
    } catch (error) {
      noted(error, 'asking whether this PC is in touch'); /* taken as unchanged */
    }
  }

  private syncNow(): SyncState {
    const { clashes } = this.view.attention(); const unseen = this.unseenNow();
    const dealOf = (st: RecState) => (st.kind === 'deal' ? st.id : (st.heads[0]?.data as { dealId?: string } | undefined)?.dealId ?? this.view.dealsOf(st.kind, st.id)[0]);
    // held-back lines, by the PC whose change they wait for (a version's id starts with the install that wrote it). How long a
    // wait has lasted is judged from when the held change was made: what it was built on was written before that and is still
    // not here, so it is the same on every start of the app, and on every PC.
    const waiting = new Map<string, SyncState['waiting'][number]>(); const held = this.view.waiting().filter(({ line }) => this.judged(line));
    const named = new Map(held.map(({ line }) => [line.pc, line.from]));          // a PC only known by its held lines
    for (const { line, missing } of held) for (const pc of new Set(missing.map((b) => b.split('.')[0]))) {
      const w = waiting.get(pc) ?? { pc, label: this.view.pcs.get(pc)?.label ?? named.get(pc) ?? null, from: [], changes: 0, since: line.at, deals: [] };
      for (const d of this.view.dealsOfLine(line)) if (!w.deals.includes(d)) w.deals.push(d);
      w.changes++; if (!w.from.includes(line.from)) w.from.push(line.from); if (line.at > w.since) w.since = line.at; waiting.set(pc, w);   // the newest: one old held change does not make a fresh wait quiet
    }
    return {
      self: { id: this.id, label: this.o.label, ...(this.cloned ? { note: COPIED } : {}) },
      peers: [...this.view.pcs.entries()].filter(([pc]) => pc !== this.id).map(([pc, p]) => ({ id: pc, label: p.label, by: p.by, lastChangeAt: p.lastChangeAt })).sort((a, b) => (a.id < b.id ? -1 : 1)),
      waiting: [...waiting.values()].sort((a, b) => (a.pc < b.pc ? -1 : 1)),
      ...(this.outSince ? { outOfTouchSince: this.outSince } : {}),
      // a clash in a deal not read yet is told once it is read: a change in a file still to open may have settled it
      clashes: clashes.flatMap((st) => { const d = dealOf(st); return d && this.isRead(this.scopeName(d)) && (CLASH_KINDS as readonly string[]).includes(st.kind) ? [{ dealId: d, kind: st.kind as ClashKind, id: st.id }] : []; }),
      ...(unseen.length ? { unseen } : {}),
    };
  }
  /**
   * The deals another PC deleted while this PC had changes to them that it had not seen, and that this PC has not kept as a
   * copy yet. Judged once the deal's files are read here: this PC's own lines about it are in them.
   */
  private unseenNow(): NonNullable<SyncState['unseen']> {
    return this.view.purgedDeals().flatMap((d) => {
      if (!this.isRead(GLOBAL) || !this.isRead(this.scopeName(d)) || this.view.known('deal', recoveredId(d, this.id))) return [];
      const u = this.view.unseenWork(d, this.id); if (!u) return [];
      const name = (this.view.lastHad('deal', d)[0]?.data as { name?: unknown } | undefined)?.name;
      return [{ dealId: d, name: typeof name === 'string' ? name : '', by: u.line.by, from: u.line.from, at: u.line.at, changes: u.lines }];
    });
  }

  /**
   * Keep a deal another PC deleted, with this PC's changes the other had not seen, as a new deal holding everything this PC had
   * of it (domain/recovered.ts). Two lines: the records first, filed under the copy, then the copy itself, in the
   * person's list. Asked again after the first line only (the app stopped between them), the records already written are
   * the same records (their ids are made from the copy's), so only what is missing is written. Once the copy is there it is
   * never made again, even after a person deletes it.
   */
  recover(dealId: string, o: { name: string; person: string }): Promise<Result<Recovered>> {
    if (this.closed) return Promise.resolve(fail({ kind: 'failed', message: 'Punchlist is starting again on the Punchlist folder' }));
    const run = this.queue.then(() => this.recoverNow(dealId, o));
    this.queue = whenSettled(run);
    return run;
  }
  private async recoverNow(dealId: string, o: { name: string; person: string }): Promise<Result<Recovered>> {
    this.refresh();
    // the copy's own files too: records written by a try cut off before the copy itself (and the app started again since) are found there
    const copyId = recoveredId(dealId, this.id);
    if (!this.readScope(GLOBAL) || !this.readScope(this.scopeName(dealId)) || !this.readScope(this.scopeName(copyId))) return fail(this.miss);
    const done = this.view.known('deal', copyId);
    if (!done && !this.view.unseenWork(dealId, this.id)) return fail({ kind: 'rejected', message: 'Nothing of this deal is left to keep' });
    // the deal as this PC had it; versions of it nobody had chosen between come too, as a choice in the copy
    const [deal, ...dealAlongside] = this.view.lastHad('deal', dealId).map((v) => v.data as Record<string, unknown>);
    if (!deal) return fail({ kind: 'notFound', message: 'Deal not found', recordId: dealId });
    const copy = recoveredDeal({ dealId, copyId, deal, dealAlongside, had: this.hadOf(dealId), name: o.name, person: o.person, at: this.clock() });
    const ids = Object.fromEntries(copy.ids);
    if (done) return ok({ dealId: copyId, ids });
    const left = copy.records.filter((r) => !this.view.known(r.kind, r.id));
    if (left.length) {
      // each record's history comes with it, under its new id
      const oldOf = new Map([...copy.ids].map(([was, now]) => [now, was]));
      // a question and its Recently deleted entry share an id: one history
      const history = [...new Set([copyId, ...left.map((r) => r.id)])].flatMap((id) => {
        const was = oldOf.get(id);
        return was ? this.view.history(was, control.limits.auditEntries).map((e) => remap(e, copy.ids)) : [];
      });
      const r = await this.commit({ by: o.person, writes: left.map((x) => ({ kind: x.kind, id: x.id, data: x.data, expectedRev: null, ...(x.alongside.length ? { alongside: x.alongside } : {}), ...(x.deletedAlongside ? { deletedAlongside: true } : {}) })),
        index: { dealId: copyId, add: left.map((x) => ({ kind: x.kind, id: x.id })) }, ...(history.length ? { audit: history } : {}) });
      if (!r.ok) return r;
    }
    const member = copy.member as { id: string };
    const r = await this.commit({ by: o.person, writes: [{ kind: 'deal', id: copyId, data: copy.deal, expectedRev: null, ...(copy.dealAlongside.length ? { alongside: copy.dealAlongside } : {}) }, { kind: 'member', id: member.id, data: member, expectedRev: null }],
      index: { dealId: GLOBAL, add: [{ kind: 'deal', id: copyId }, { kind: 'member', id: member.id }] } });
    return r.ok ? ok({ dealId: copyId, ids }) : r;
  }
  /** everything filed under a deal, as this PC had it: each record's current versions, null for a version that deletes it */
  private hadOf(dealId: string): Had[] {
    return this.view.filedUnder(dealId).map(({ kind, id }) => ({ kind, id, versions: this.view.state(kind, id, true).heads.map((v) => (v.del ? null : v.data)) }));
  }
  async sync(): Promise<Result<SyncState>> { this.refresh(); return ok(this.syncNow()); }
  async seen(dealId?: string): Promise<Result<Seen>> {
    const observed = this.view.seenNow();
    if (!dealId) return ok(observed);
    // #1739: Load this install's earlier work on a cold deal without counting newly read peer work as seen.
    if (!this.readScope(this.scopeName(dealId))) return fail(this.miss);
    return ok({ ...observed, [this.id]: this.view.seenNow()[this.id] ?? [] });
  }

  async checkLocalSeen(dealId: string, seen: Seen): Promise<Result<void>> {
    const scope = this.scopeName(dealId);
    const unread = this.refresh(true, scope);
    if (unread) return fail(unread);
    if (!this.readScope(scope)) return fail(this.miss);
    const changed = this.deletionChangedLocally(dealId, seen);
    return changed ? fail(changed) : ok(undefined);
  }

  private deletionChangedLocally(dealId: string, seen: Seen): Failure | undefined {
    if (!this.view.changedLocallySince(dealId, this.id, seen)) return;
    return { kind: 'conflict', message: 'Work on this deal changed during confirmation', recordId: dealId };
  }

  /**
   * The id of a record that breaks the set precondition (#410): one that now exists under the deal and is not among the
   * ids the plan read, or one the plan read that is gone.
   */
  private unexpectedMember(tx: Transaction, had: (kind: RecordKind, id: string) => boolean): string | undefined {
    // #1739: An edit can observe the deal's items and the firm's lists in one transaction.
    for (const set of expectedMemberSets(tx)) {
      const unexpected = this.unexpectedMemberIn(set, had);
      if (unexpected) return unexpected;
    }
  }

  private unexpectedMemberIn(
    set: NonNullable<ReturnType<typeof expectedMemberSets>>[number], had: (kind: RecordKind, id: string) => boolean,
  ): string | undefined {
    const planned = new Set(set.ids);
    const ids = set.dealId === GLOBAL ? this.view.ids(set.kind)
      : this.view.filedUnder(set.dealId).filter(({ kind }) => kind === set.kind).map(({ id }) => id);
    const live = ids.filter((id) => this.loaded(set.kind, id, had(set.kind, id)));
    const liveIds = new Set(live);
    return live.find((id) => !planned.has(id)) ?? set.ids.find((id) => !liveIds.has(id));
  }

  /** `asHad`: as this PC had it, though its deal has been deleted (a change to it written before this PC's copy is made) */
  private loaded(kind: RecordKind, id: string, asHad = false): Loaded | null {
    const st = this.view.state(kind, id, asHad); if (!st.heads.length || (st.heads.length === 1 && st.heads[0].del)) return null;
    const h = st.heads[0]; const envelope = { schema: Math.max(...st.heads.map((v) => v.schema)), kind, rev: st.rev, updatedAt: h.at, data: h.data };
    if (st.heads.length === 1) return loadedSingleHead(st, envelope, this.view, this.id);
    // a deleted version carries the copy its deletion note kept, so a person choosing sees the words that were deleted
    const held = (v: (typeof st.heads)[number]) => (this.view.lineMate(v, 'tombstone', id)?.data as { snapshot?: unknown } | undefined)?.snapshot;
    const conflict: Version[] = st.heads.map((v) => ({ id: v.ver, by: v.by, from: v.from, at: v.at, data: v.del ? undefined : v.data, ...(v.del ? { deleted: true, ...(held(v) ? { held: held(v) } : {}) } : {}), ...(v.pc === this.id ? { here: true } : {}) }));
    if (kind === 'question') for (const [i, v] of st.heads.entries()) conflict[i].drafts = this.draftsIn(v);
    return { kind, id, rev: st.rev, envelope, conflict };
  }
  /** every draft request held anywhere in a version's history, back through each version it was based on (#22) */
  private draftsIn(head: Ver): string[] {
    const visited = new Set<string>();
    const drafts = new Set<string>();
    const todo = [head.ver];
    while (todo.length) {
      const ver = todo.pop()!;
      const version = visited.has(ver) ? undefined : this.view.version(ver);
      visited.add(ver);
      if (!version) continue;
      const opId = (version.data as { draft?: { opId?: unknown } } | undefined)?.draft?.opId;
      if (typeof opId === 'string') drafts.add(opId);
      todo.push(...version.base);
    }
    return [...drafts];
  }
  /** a record as it stands, read at once, for a caller that cannot wait; not for ops */
  peek(kind: Exclude<RecordKind, 'op'>, id: string): Loaded | null { this.readFor(kind, id); return this.loaded(kind, id); }
  /** A deal's indexed records, or null if its files cannot be read. */
  peekAll(kind: Exclude<RecordKind, 'op'>, dealId: string): Loaded[] | null {
    if (!this.readScope(this.scopeName(dealId))) return null;
    const ids = kind === 'familyLink' ? this.view.familyLinkIds(dealId)
      : this.view.index(dealId).filter((entry) => entry.kind === kind).map((entry) => entry.id);
    return this.loadedRecords(kind, ids);
  }

  private loadedRecords(kind: RecordKind, ids: string[]): Loaded[] {
    return ids.map((id) => this.loaded(kind, id)).filter((record): record is Loaded => record !== null);
  }

  async get(kind: RecordKind, id: string): Promise<Result<Loaded | null>> {
    if (kind === 'op') {
      this.settleNow();
      return this.readJournalOperation(id);
    }
    if (!this.readFor(kind, id)) return fail(this.miss);
    return ok(this.loaded(kind, id));
  }
  async list(kind: RecordKind, dealId?: string): Promise<Result<Loaded[]>> {
    if (kind === 'op') { this.settleNow(); return this.ops.list(); }
    // one deal's records: that deal is read first, if it has not been; every record of a kind: every deal is
    // (a deal's records are written to its own files, or with the deals in `_` when the same change is about the deals)
    if (dealId !== undefined) {
      const records = this.peekAll(kind, dealId);
      return records ? ok(records) : fail(this.miss);
    }
    if (!(ONLY_IN_DEALS.has(kind) ? this.readScope(GLOBAL) : this.readAll())) return fail(this.miss);
    return ok(this.loadedRecords(kind, this.view.ids(kind)));
  }
  async draftAnswerCandidates(dealId: string): Promise<Result<Loaded[]>> {
    if (!this.readScope(this.scopeName(dealId))) return fail(this.miss);
    return ok(this.loadedRecords('question', this.view.draftAnswerIds(dealId)));
  }

  /** a record's history is written with its changes, in its deal's files; the record is not named by kind here, so every deal is read */
  async audit(recordId: string): Promise<Result<AuditEntry[]>> {
    // a deal that cannot be read just now fails this only when the record may be in it: not for a record of a deal that is read
    if (!this.readAll() && !KINDS.some((k) => { const ds = this.dealsOfRecord(k, recordId); return this.view.state(k, recordId).heads.length > 0 && ds.every((d) => this.isRead(this.scopeName(d))); })) return fail(this.miss);
    return ok(this.view.audit(recordId, control.limits.auditEntries));
  }

  /**
   * One change at a time. A change is checked against what is there, then waits on this PC's own store, then is written
   * under the next number: two started together would both pass the checks and take the same number, and one would be
   * lost. The second waits until the first is written, and is checked against it.
   */
  private queue: Promise<unknown> = Promise.resolve();
  transaction(tx: Transaction): Promise<Result<Record<string, number>>> {
    if (this.closed) return Promise.resolve(fail({ kind: 'failed', message: 'Punchlist is starting again on the Punchlist folder' }));
    const run = this.queue.then(() => this.commit(tx));
    this.queue = whenSettled(run);
    return run;
  }

  /** Uncertain appends are settled from the files that could hold the receipt (#565). */
  private async readJournalOperation(id: string, writeReceipt = false): Promise<Result<Loaded | null>> {
    const read = await this.ops.get(id);
    if (!this.changes.hasPending || !read.ok || !read.value) return read;
    if (!Journal.needsReceipt(read.value.envelope.data)) return read;
    const pending = this.changes.pendingFiles(id);
    if (!pending.size) return read;

    let names: string[];
    try {
      names = this.o.shared.list();
    } catch (error) {
      return failedAs('unreachable', UNREADABLE.message, error);
    }
    const changed = new Set<string>();
    const files = names.filter((name) => pending.has(name));
    // A getter can remember the confirmed receipt. Only a queued write can persist it here (#565).
    const loaded = this.readFiles(files, changed, writeReceipt);
    this.tell(changed);
    const recorded = await this.ops.get(id);
    if (!loaded && recorded.ok && Journal.needsReceipt(recorded.value?.envelope.data)) return fail(LOCKED);
    return recorded;
  }

  /** A local journal change still checks for a shared append before replacing its receipt (#565). */
  private async saveJournal(tx: Transaction) {
    if (this.changes.hasPending) {
      for (const write of tx.writes) {
        const state = (write.data as { state?: unknown } | null)?.state;
        if (write.expectedRev === null || state === 'interrupted') continue;
        const current = await this.readJournalOperation(write.id, true);
        if (!current.ok) return current;
      }
    }
    return this.ops.transaction(tx);
  }

  private appendChange(file: string, text: string, seq: number): Result<void> {
    this.seq = seq;
    return this.changes.appendShared(this.o.shared, file, text, full);
  }

  // #1739: Check the local deletion observation after refreshing, before forwarding or writing any records.
  private purgeRefusal(tx: Transaction, seen: Seen | undefined): Failure | undefined {
    const dealId = tx.purgeDeal;
    if (!dealId) return;
    if (tx.checkLocalSeen && seen) {
      const changed = this.deletionChangedLocally(dealId, seen);
      if (changed) return changed;
    }
    // A whole deal cannot be removed while changes from another PC are held back.
    if (this.view.waiting().some(({ line }) => this.view.dealsOfLine(line).includes(dealId))) {
      return { kind: 'rejected', message: WAITING_DELETE };
    }
  }

  /** Read-only preconditions require the revisions the plan read (#88). */
  private changedRead(expects: Transaction['expects'], asHad: Set<string>): Failure | undefined {
    for (const expected of expects ?? []) {
      const had = asHad.has(recKey(expected.kind, expected.id));
      const rev = this.loaded(expected.kind, expected.id, had)?.rev ?? 0;
      const refused = revisionRefusal(expected.id, expected.rev, rev);
      if (refused) return refused;
    }
  }

  private async commit(asked: Transaction): Promise<Result<Record<string, number>>> {
    this.settleNow();
    // The journal stays on this PC. Its records never go into the change file.
    const allDeletes = asked.deletes ?? [];
    const opDeletes = allDeletes.filter(({ kind }) => kind === 'op');
    const opTx = { writes: asked.writes.filter(({ kind }) => kind === 'op'), deletes: opDeletes };
    const writes = asked.writes.filter(({ kind }) => kind !== 'op');
    const deletes = allDeletes.filter(({ kind }) => kind !== 'op');
    const local = opTx.writes.length + opDeletes.length > 0;
    const shared = hasSharedChanges(asked, writes, deletes);
    if (!shared && !hasReadPreconditions(asked)) return this.saveJournal(opTx);

    // Without a caller's observation, use what this PC had seen before refreshing.
    const seen = asked.purgeDeal ? asked.seen ?? this.view.seenNow() : undefined;
    const ready = this.prepareCommit(asked, writes, deletes, seen);
    if (!ready.ok) return ready;
    if (!shared) return local ? this.saveJournal(opTx) : ok({});

    const change = ready.value;
    const had: HadRecord = (kind, id) => change.asHad.has(recKey(kind, id));
    const built = this.transactionLine(change, had, seen, opTx.writes.at(-1)?.id);
    if (!built.ok) return built;
    const refused = local ? this.ops.refusal(opTx) : null;
    if (refused) return fail(refused);
    const line = built.value;
    const appended = this.appendLine(this.transactionScope(change), line);
    if (!appended.ok) return appended;

    const revs = this.committedRevs(writes, change.moved, had);
    if (local) await this.noteAppendedOperation(opTx, line.op, revs, asked.completeReceipt);
    this.lastSync = JSON.stringify(this.syncNow());
    this.tellForwarded(change);
    return ok(revs);
  }

  private prepareCommit(tx: Transaction, writes: Write[], deletes: Delete[], seen?: Seen): Result<PreparedChange> {
    const readsFirmLists = [...writes, ...(tx.expects ?? [])].some(({ kind }) => kind === 'firmList');
    const unread = this.refresh(true, readsFirmLists ? GLOBAL : undefined);
    if (unread) return fail(unread);
    if (!this.readForChange(writes, deletes, tx)) return fail(this.miss);
    if (this.cloned) return fail({ kind: 'rejected', message: COPIED });
    const purgeRefusal = this.purgeRefusal(tx, seen);
    if (purgeRefusal) return fail(purgeRefusal);
    // Work that arrived after a peer deleted the deal belongs in this PC's recovered copy.
    const copied = this.toCopy(tx, writes, deletes);
    if (!copied.ok) return copied;
    const refused = this.changedCommit(copied.value);
    return refused ? fail(refused) : copied;
  }

  private changedCommit({ writes, deletes, tx, asHad }: PreparedChange): Failure | undefined {
    const had: HadRecord = (kind, id) => asHad.has(recKey(kind, id));
    const reopening = new Set(tx.reopen?.map(({ kind, id }) => recKey(kind, id)));
    for (const write of writes) {
      // Withdrawing a conflict choice is checked against its original heads while building the line.
      if (reopening.has(recKey(write.kind, write.id))) continue;
      const refused = this.changedWrite(write, had(write.kind, write.id));
      if (refused) return refused;
    }
    for (const deletion of deletes) {
      const refused = this.changedDeletion(deletion, had(deletion.kind, deletion.id));
      if (refused) return refused;
    }
    const read = this.changedRead(tx.expects, asHad);
    if (read) return read;
    const member = this.unexpectedMember(tx, had);
    if (member) return { kind: 'conflict', message: CHANGED, recordId: member };
  }

  private changedWrite(write: Write, had: boolean): Failure | undefined {
    const { kind, id, expectedRev } = write;
    const current = this.loaded(kind, id, had);
    if (current && current.envelope.schema > CURRENT_SCHEMA && !write.keepsSchema) {
      return { kind: 'rejected', message: NEWER };
    }
    const refused = current?.conflict && refusedHeads(write, current.conflict);
    if (refused) return refused;
    if (expectedRev === null && current) {
      return { kind: 'conflict', message: CHANGED, recordId: id, actual: current.rev };
    }
    // The deletion is one of the original deal's versions when this PC had it.
    if (kind === 'deal' && had) return;
    if (typeof expectedRev === 'number') return revisionRefusal(id, expectedRev, current?.rev ?? 0);
  }

  private changedDeletion(deletion: Delete, had: boolean): Failure | undefined {
    const { kind, id, expectedRev } = deletion;
    const current = this.loaded(kind, id, had);
    if (current && current.envelope.schema > CURRENT_SCHEMA) return { kind: 'rejected', message: NEWER };
    const refused = current?.conflict && refusedHeads(deletion, current.conflict);
    if (refused) return refused;
    if (expectedRev !== null) return revisionRefusal(id, expectedRev, current?.rev ?? 0);
  }

  private transactionLine(
    { tx, writes, deletes, moved }: PreparedChange, had: HadRecord, seen: Seen | undefined, op?: string,
  ): Result<Line> {
    const seq = this.seq + 1;
    const recs: RecChange[] = [];
    const retract: string[] = [];
    // The tag keeps version IDs distinct even if a copied install writes under the same ID and line number.
    const tag = globalThis.crypto.randomUUID().slice(0, 8);
    const nextVersion = () => `${this.id}.${seq}.${recs.length}.${tag}`;
    const reopen = new Map(tx.reopen?.map((record) => [recKey(record.kind, record.id), record]));
    for (const write of writes) {
      const again = reopen.get(recKey(write.kind, write.id));
      if (again) {
        const chosen = this.reopenedVersion(write, again.versions);
        if (!chosen.ok) return chosen;
        retract.push(chosen.value);
      } else this.addWrite(recs, write, had(write.kind, write.id), nextVersion);
    }
    this.markForwardedChanges(recs, moved);
    for (const { kind, id, undoesImport } of deletes) {
      recs.push({
        kind, id, ver: nextVersion(), base: this.view.bases(kind, id, had(kind, id)), del: true,
        ...(undoesImport ? { undoesImport: true } : {}),
      });
    }
    return ok({
      v: 1, schema: lineSchema(recs), pc: this.id, seq, at: this.clock(),
      by: tx.by ?? tx.audit?.[0]?.actor ?? this.o.user(), from: this.o.label, recs,
      ...(tx.audit?.length ? { audit: tx.audit } : {}),
      ...(tx.index ? { index: tx.index } : {}),
      ...(retract.length ? { retract } : {}),
      ...(tx.purgeDeal ? { purge: tx.purgeDeal, seen } : {}),
      // The Store puts the operation being settled last, after the original operation for Undo.
      op,
    });
  }

  private reopenedVersion(write: Write, versions: Version[]): Result<string> {
    const { heads } = this.view.state(write.kind, write.id);
    const chosen = heads.length === 1 ? heads[0] : null;
    if (!chosen || !versions.every(({ id }) => chosen.base.includes(id))) {
      return fail({ kind: 'conflict', message: CHANGED, recordId: write.id });
    }
    return ok(chosen.ver);
  }

  private addWrite(recs: RecChange[], write: Write, had: boolean, nextVersion: () => string) {
    const { kind, id } = write;
    const was = write.keepsSchema ? this.loaded(kind, id, had)?.envelope.schema : undefined;
    const base = write.beside ? this.view.basesBeside(kind, id, had) : this.view.bases(kind, id, had);
    recs.push(recordChangeForWrite(write, nextVersion(), base, was));
    if (write.expectedRev !== null) return;
    // When a clash is copied, its versions stand beside the new record.
    for (const other of write.alongside ?? []) {
      recs.push({ kind, id, ver: nextVersion(), base: [], data: other, schema: schemaOf(kind, other) });
    }
    if (write.deletedAlongside) recs.push({ kind, id, ver: nextVersion(), base: [], del: true });
  }

  private transactionScope({ tx, writes, deletes }: PreparedChange): string {
    if (tx.index?.dealId === GLOBAL || tx.purgeDeal || [...writes, ...deletes].some(({ kind }) => kind === 'deal')) {
      return GLOBAL;
    }
    const deal = tx.index?.dealId
      ?? writes.map(({ kind, id, data }) => this.dealOfChange(kind, id, data)).find(Boolean)
      ?? deletes.map(({ kind, id }) => this.dealOfChange(kind, id, null)).find(Boolean)
      ?? tx.audit?.[0]?.dealId ?? GLOBAL;
    // The scope is used in a file name.
    return /^[A-Za-z0-9][A-Za-z0-9_]*$/.test(deal) ? deal : GLOBAL;
  }

  private dealOfChange(kind: RecordKind, id: string, data: unknown): string | undefined {
    const dealId = (data as { dealId?: string } | null)?.dealId;
    if (dealId !== undefined && dealId !== null) return dealId;
    const head = this.view.state(kind, id).heads[0]?.data as { dealId?: string } | undefined;
    return head?.dealId;
  }

  private appendLine(scope: string, line: Line): Result<void> {
    const text = JSON.stringify(line) + '\n';
    const size = bytes(text);
    const limit = this.o.segmentBytes ?? 1_000_000;
    let segment = this.segment.get(scope) ?? { n: 1, size: 0 };
    if (segment.size > 0 && segment.size + size > limit) segment = { n: segment.n + 1, size: 0 };
    const file = `changes-${this.id}-${scope}-${String(segment.n).padStart(4, '0')}.jsonl`;
    // Append to this PC's copy first so a line lost during sync can be restored.
    const appended = this.appendChange(file, text, line.seq);
    if (!appended.ok) return appended;
    this.segment.set(scope, { n: segment.n, size: segment.size + size });
    this.view.add(line, true);
    this.read.set(file, (this.read.get(file) ?? 0) + size);
    this.ownLines.add(text.slice(0, -1));
    return ok(undefined);
  }

  private committedRevs(writes: Write[], moved: Map<string, string>, had: HadRecord): Record<string, number> {
    const revs: Record<string, number> = {};
    for (const { kind, id } of writes) {
      revs[id] = this.view.state(kind, moved.get(id) ?? id, had(kind, id)).rev;
    }
    return revs;
  }

  private tellForwarded({ asHad, moved, writes, deletes }: PreparedChange) {
    // The Store needs the recovered copy and the records that changed in it.
    if (asHad.size) {
      for (const watcher of this.watchers) watcher({ kind: 'sync', id: '' });
    }
    if (moved.size) this.tell([...writes, ...deletes].map(({ kind, id }) => recKey(kind, id)));
  }

  /** Use the confirmed change line if the journal cannot take its receipt yet (#565). */
  private async noteAppendedOperation(
    tx: Transaction, id: string | undefined, revs: Record<string, number>, complete: Transaction['completeReceipt'],
  ) {
    const saved = await this.saveAppendedReceipt(tx, id, revs, complete).catch((error) => {
      noted(error, 'saving a confirmed operation');
      return null;
    });
    if (saved?.ok) Object.assign(revs, saved.value);
    // The Store will try the journal again with its complete result and Undo data.
    else if (id) this.ops.landed([id], false);
  }

  private async saveAppendedReceipt(
    tx: Transaction, id: string | undefined, revs: Record<string, number>, complete: Transaction['completeReceipt'],
  ) {
    const writes = tx.writes.map((write) => {
      if (write.id === id && complete) return { ...write, data: complete(revs) };
      return this.withImportResultRevisions(write, id, revs);
    });
    return this.ops.transaction({ ...tx, writes });
  }

  /** The commit assigns revisions before the caller can receive its receipt. */
  private withImportResultRevisions(
    write: Write, operationId: string | undefined, revs: Record<string, number>,
  ): Write {
    if (write.id !== operationId) return write;
    const operation = write.data as Operation | null;
    if (operation?.command !== 'ImportQuestions' || !operation.results) return write;
    const results = Object.fromEntries(Object.entries(operation.results).map(([key, result]) => {
      const id = key.slice(key.indexOf('/') + 1);
      return [key, result && typeof revs[id] === 'number' ? { ...result, rev: revs[id] } : result];
    }));
    return { ...write, data: { ...operation, results } };
  }

  /** Forwarded saves must remain distinguishable from edits made directly in the recovered copy. */
  private markForwardedChanges(records: RecChange[], moved: Map<string, string>): void {
    const originals = new Map([...moved].map(([original, copy]) => [copy, original]));
    for (const record of records) {
      const original = originals.get(record.id);
      if (original && !record.del) record.recoveredFrom = original;
    }
  }

  /** Rebase only fields that no direct edit in the copy has touched, including changes later reverted. */
  private copyWrite(write: Write, to: string, ids: Map<string, string>, reopened: boolean): Result<Write> {
    const now = this.loaded(write.kind, to);
    if ((!now && this.view.known(write.kind, to)) || now?.conflict || write.resolves || write.beside || reopened) {
      return fail({ kind: 'rejected', message: DEAL_DELETED });
    }
    const before = this.view.lastHad(write.kind, write.id)[0]?.data;
    if (this.removesUnseen(write, before)) return fail({ kind: 'rejected', message: DEAL_DELETED });
    const heads = this.view.state(write.kind, to).tips.map((id) => this.view.version(id)!);
    if (recoveredWriteClashes({
      originalId: write.id, had: before, wrote: write.data, heads, version: (id) => this.view.version(id),
    })) return fail({ kind: 'rejected', message: DEAL_DELETED });
    return ok({
      kind: write.kind, id: to, data: changedOnto(before, write.data, now?.envelope.data, ids), expectedRev: 'any',
    });
  }

  /**
   * A save that leaves out a field, prepared on an older version than this PC had: the field may have arrived after
   * the save was prepared (an AI draft), so its absence is not a person's choice to remove it (#664).
   */
  private removesUnseen(write: Write, before: unknown): boolean {
    if (typeof write.expectedRev !== 'number') return false;
    const stale = write.expectedRev !== this.view.state(write.kind, write.id, true).rev;
    return stale && removedFields(before, write.data).length > 0;
  }

  /**
   * A change to a record of a deal another PC deleted. Refused where this PC deleted the deal. Where this PC's copy of the
   * deal holds the record already (or the copy is made, for a record new to it), the change goes to the copy: only the fields
   * it changes, laid over the copy's record as it is now, under the copy's ids. Before that, it is written to the record as
   * this PC had it (`asHad`), and the copy, made next, takes it. `moved` is each record's id in the copy, by the id it was asked by.
   */
  private toCopy(tx: Transaction, writes: Write[], deletes: Delete[]): Result<{ tx: Transaction; writes: Write[]; deletes: Delete[]; asHad: Set<string>; moved: Map<string, string> }> {
    const asHad = new Set<string>(); const moved = new Map<string, string>(); const ids = new Map<string, string>(); const worked = new Set<string>();
    for (const r of [...writes, ...deletes]) for (const d of this.view.goneWith(r.kind, r.id, ('data' in r ? r.data as { dealId?: unknown } | null : null)?.dealId)) {
      if (this.view.deletedBy(d).includes(this.id)) return fail({ kind: 'rejected', message: DEAL_GONE });
      const copyId = recoveredId(d, this.id);
      if (!this.readScope(this.scopeName(copyId))) return fail(this.miss);
      if (this.lateWriteDropped(r, copyId)) return fail({ kind: 'rejected', message: DEAL_GONE });
      const made = this.view.known('deal', copyId);
      if (!worked.has(d)) { worked.add(d); for (const [was, now] of recoveredIds(d, copyId, this.hadOf(d))) if (was !== d || made) ids.set(was, now); }
      // a record new to the deal takes the id it would have had in the copy
      const to = r.kind === 'deal' ? copyId : ids.get(r.id) ?? recoveredIds(d, copyId, [{ kind: r.kind, id: r.id, versions: ['data' in r ? r.data : null] }]).get(r.id);
      if (to && (made || this.view.known(r.kind, to))) moved.set(r.id, to); else asHad.add(recKey(r.kind, r.id));
    }
    if (!moved.size) return ok({ tx, writes, deletes, asHad, moved });
    const map = new Map([...ids, ...moved]); const reopened = new Set((tx.reopen ?? []).map((r) => recKey(r.kind, r.id)));
    const w2: Write[] = []; const d2: Delete[] = [];
    for (const w of writes) {
      const to = moved.get(w.id); if (!to) { w2.push(w); continue; }
      const copied = this.copyWrite(w, to, map, reopened.has(recKey(w.kind, w.id)));
      if (!copied.ok) return copied;
      w2.push(copied.value);
    }
    for (const d of deletes) {
      const to = moved.get(d.id); if (!to) { d2.push(d); continue; }
      const heads = this.view.state(d.kind, to).tips.map((id) => this.view.version(id)!);
      if (recoveredWriteClashes({
        originalId: d.id, deleting: true, heads, version: (id) => this.view.version(id),
        // A forwarded delete's companion tombstone already records its original id.
        forwardedDeletion: (version) => this.view.lineMate(version, 'tombstone', to)?.recoveredFrom === d.id,
      })) return fail({ kind: 'rejected', message: DEAL_DELETED });
      const now = this.loaded(d.kind, to); if (!now) continue;          // deleted in the copy already
      if (now.conflict || d.resolves) return fail({ kind: 'rejected', message: DEAL_DELETED });
      d2.push({ kind: d.kind, id: to, expectedRev: null });
    }
    // what is filed, and the history written, go with the records: under the copy, once it is made
    return ok({ tx: { ...tx, ...(tx.index ? { index: remap(tx.index, map) } : {}), ...(tx.audit ? { audit: remap(tx.audit, map) } : {}) }, writes: w2, deletes: d2, asHad, moved });
  }

  /**
   * A save to a deleted deal that nothing would keep: a person's place on it (members are not copied), or anything
   * once this PC's recovered copy was deleted too (#222). It is refused, so the caller can keep the submitted text.
   */
  private lateWriteDropped(record: Write | Delete, copyId: string): boolean {
    if (!('data' in record)) return false;
    return record.kind === 'member' || this.view.goneWith('deal', copyId).length > 0;
  }

  /**
   * Before a change is checked and written, every deal it touches is read, so it is judged against all of that deal's changes
   * and built on its latest versions (a change built on part of a record's history would stand as a needless choice beside
   * it). A record with no deal known (one not found, with no `dealId` of its own) may be in a deal not read yet: every deal is.
   */
  private readForChange(
    writes: Transaction['writes'], deletes: NonNullable<Transaction['deletes']>, tx: Transaction,
  ): boolean {
    if (this.allRead) return true;
    if (!this.readScope(GLOBAL)) return false;
    for (const dealId of dealScopes(tx, writes)) {
      if (!this.readScope(this.scopeName(dealId))) return false;
    }
    for (const record of [...writes, ...deletes, ...(tx.expects ?? [])]) {
      if (!this.readRecordScope(record)) return false;
      if (this.allRead) return true;
    }
    return true;
  }

  private readRecordScope(record: { kind: RecordKind; id: string; data?: unknown }): boolean {
    const { kind, id } = record;
    // A deal change that also changed checklist items can be written in the deal's own files.
    if (kind === 'deal' && !this.readScope(this.scopeName(id))) return false;
    const known = this.dealsOfRecord(kind, id);
    if (known.length || ONLY_IN_DEALS.has(kind)) {
      return known.every((dealId) => this.readScope(this.scopeName(dealId)));
    }
    const data = record.data as { dealId?: unknown } | null | undefined;
    return typeof data?.dealId === 'string' || this.view.state(kind, id).heads.length > 0 || this.readAll();
  }

  /** Changes made on other PCs are found by looking: sync clients do not reliably say when a file has changed. */
  watch(onChange: (change: { kind: RecordKind | 'sync'; id: string }) => void, everyMs = 5000): () => void {
    this.watchers.add(onChange);
    if (!this.timer) { this.timer = setInterval(() => this.refresh(), everyMs); (this.timer as any).unref?.(); }
    return () => { this.watchers.delete(onChange); if (!this.watchers.size && this.timer) { clearInterval(this.timer); this.timer = null; } };
  }
}
