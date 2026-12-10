import type { Envelope } from '../domain/model';
import { noted } from '../ports/errorNotes';
import {
  sameJournalFileFields, sameJournalMetadata, type JournalCursor, type JournalFolder, type JournalRead,
} from './journalFolder';
import {
  encodeJournalFrame, journalFrameSize, scanJournalFrames, type JournalMutation, type JournalScan,
} from './journalFrames';

type AppendAttempt = { base: JournalCursor; frame: Buffer; bases: Map<string, Envelope | undefined> };
type Damage = { cursor: JournalCursor; original: Buffer; verified: Buffer; archived: boolean };

export class JournalFile {
  private cursor?: JournalCursor;
  private records = new Map<string, Envelope>();
  private waiting = new Set<string>();
  private singletonSizes = new Map<string, number>();
  private compactBytes = 0;
  private damage?: Damage;
  private attempt?: AppendAttempt;
  private reconciled?: { cursor: JournalCursor; frame: Buffer };

  constructor(private folder: JournalFolder, private name: string, private clock: () => string) {}

  get(id: string): Envelope | undefined {
    return this.records.get(id);
  }

  entries(): Iterable<[string, Envelope]> {
    return this.records;
  }

  pending(): Iterable<string> {
    return this.waiting;
  }

  private read(cursor?: JournalCursor): JournalRead {
    try {
      return this.folder.readJournalBytes(this.name, cursor);
    } catch (error) {
      this.cursor = undefined;
      throw error;
    }
  }

  refresh(): void {
    this.reconcile();
    const read = this.read(this.cursor);
    if (read.kind === 'unchanged') {
      return;
    }
    if (read.kind === 'missing') {
      this.replay(read);
      return;
    }
    const scan = scanJournalFrames(read.bytes);
    if (read.kind === 'suffix' && scan.damage.length) {
      const whole = this.read();
      if (whole.kind === 'missing') {
        this.replay(whole);
      } else if (whole.kind === 'whole') {
        this.replay(whole, scanJournalFrames(whole.bytes));
      } else {
        throw new Error('Could not reopen the damaged journal');
      }
      return;
    }
    this.replay(read, scan);
  }

  private replay(
    read: Exclude<JournalRead, { kind: 'unchanged' }>,
    scan?: ReturnType<typeof scanJournalFrames>,
  ): void {
    if (read.kind !== 'suffix') {
      this.records.clear();
      this.waiting.clear();
      this.singletonSizes.clear();
      this.compactBytes = 0;
    }
    if (read.kind === 'missing') {
      this.cursor = undefined;
      this.damage = undefined;
      return;
    }
    if (!scan) {
      return;
    }
    for (const frame of scan.frames) {
      this.apply(frame.mutations);
    }
    this.cursor = read.cursor;
    if (!scan.damage.length) {
      this.damage = undefined;
      return;
    }
    const original = Buffer.from(read.bytes);
    const previous = this.damage;
    const archived = !!previous?.archived && sameJournalFileFields(previous.cursor, read.cursor)
      && sameJournalMetadata(previous.cursor, read.cursor) && previous.original.equals(original);
    const verified = Buffer.concat(scan.frames.map(({ start, end }) => original.subarray(start, end)));
    this.damage = { cursor: read.cursor, original, verified, archived };
    try {
      this.archive();
      if (scan.tornTail) {
        this.repair();
      }
    } catch (error) {
      noted(error, 'preserving the damaged journal');
    }
  }

  private apply(mutations: readonly JournalMutation[]): void {
    for (const mutation of mutations) {
      if ('delete' in mutation) {
        this.compactBytes -= this.singletonSizes.get(mutation.delete) ?? 0;
        this.singletonSizes.delete(mutation.delete);
        this.records.delete(mutation.delete);
        this.waiting.delete(mutation.delete);
      } else {
        const { id, env } = mutation.put;
        const size = journalFrameSize([mutation]);
        this.compactBytes += size - (this.singletonSizes.get(id) ?? 0);
        this.singletonSizes.set(id, size);
        this.records.set(id, env);
        const state = (env.data as { state?: unknown } | null)?.state;
        if (state === 'pending' || state === 'interrupted') {
          this.waiting.add(id);
        } else {
          this.waiting.delete(id);
        }
      }
    }
  }

  private archive(): void {
    const damage = this.damage;
    if (!damage || damage.archived) {
      return;
    }
    const stem = `${this.name.replace(/\.json$/, '')}.damaged-${this.clock().replace(/[:.]/g, '-')}`;
    let name = `${stem}.json`;
    for (let suffix = 2; this.folder.readJournalBytes(name).kind !== 'missing'; suffix++) {
      name = `${stem}-${suffix}.json`;
    }
    this.folder.writeJournalBytes(name, damage.original);
    damage.archived = true;
  }

  private replace(bytes: Uint8Array): void {
    this.cursor = undefined;
    this.folder.writeJournalBytes(this.name, bytes);
    this.refresh();
  }

  private repair(): void {
    if (this.damage) {
      this.replace(this.damage.verified);
    }
  }

  prepareWrite(): void {
    this.refresh();
    this.archive();
  }

  private reconcile(): void {
    const attempt = this.attempt;
    if (!attempt) {
      return;
    }
    const read = this.read();
    if (read.kind !== 'whole' || !matchesAttempt(read, attempt)) {
      this.attempt = undefined;
      return;
    }
    this.folder.syncJournalFile(this.name, read.cursor);
    this.attempt = undefined;
    this.reconciled = { frame: attempt.frame, cursor: read.cursor };
  }

  takeReconciled(frame: Buffer): boolean {
    const reconciled = this.reconciled;
    this.reconciled = undefined;
    return !!reconciled && !!this.cursor && sameJournalFileFields(reconciled.cursor, this.cursor)
      && sameJournalMetadata(reconciled.cursor, this.cursor) && reconciled.frame.equals(frame);
  }

  commit(mutations: readonly JournalMutation[]): void {
    this.prepareWrite();
    if (!mutations.length) {
      return;
    }
    const text = encodeJournalFrame(mutations);
    const frame = Buffer.from(text);
    if (this.takeReconciled(frame)) {
      return;
    }
    this.repair();
    const base = this.cursor;
    if (!base) {
      this.folder.writeJournalBytes(this.name, frame);
      this.maintain();
      return;
    }
    try {
      this.folder.append(this.name, text);
    } catch (error) {
      this.cursor = undefined;
      const bases = new Map(mutations.map((mutation) => {
        const id = 'put' in mutation ? mutation.put.id : mutation.delete;
        return [id, this.records.get(id)] as const;
      }));
      this.attempt = { base, frame, bases };
      try {
        this.refresh();
        if (this.takeReconciled(frame)) {
          return;
        }
      } catch (reconcileError) {
        noted(reconcileError, 'reconciling the failed journal append');
      }
      throw error;
    }
    this.maintain();
  }

  private maintain(): void {
    try {
      this.refresh();
      this.compact();
    } catch (error) {
      noted(error, 'maintaining the synced journal');
    }
  }

  private compact(): void {
    const total = this.cursor?.size ?? 0;
    const live = this.compactBytes;
    if (this.damage || total <= live || total - live < live) {
      return;
    }
    const frames = Array.from(this.records, ([id, env]) => encodeJournalFrame([{ put: { id, env } }]));
    this.replace(Buffer.from(frames.join('')));
  }
}

function matchesAttempt(read: Extract<JournalRead, { bytes: Uint8Array }>, attempt: AppendAttempt): boolean {
  const { base, frame, bases } = attempt;
  if (!sameJournalFileFields(base, read.cursor) || read.bytes.length !== base.size + frame.length
    || !frame.equals(read.bytes.subarray(base.size))) {
    return false;
  }
  const scan = scanJournalFrames(read.bytes);
  if (scan.damage.length || scan.frames.at(-1)?.start !== base.size) {
    return false;
  }
  const persisted = replayAttemptBases(scan.frames, bases);
  return [...bases].every(([id, env]) => JSON.stringify(persisted.get(id)) === JSON.stringify(env));
}

function replayAttemptBases(frames: JournalScan['frames'], bases: AppendAttempt['bases']): Map<string, Envelope> {
  const persisted = new Map<string, Envelope>();
  for (let index = 0; index < frames.length - 1; index++) {
    for (const mutation of frames[index].mutations) {
      if ('delete' in mutation) {
        if (bases.has(mutation.delete)) {
          persisted.delete(mutation.delete);
        }
      } else if (bases.has(mutation.put.id)) {
        persisted.set(mutation.put.id, mutation.put.env);
      }
    }
  }
  return persisted;
}
