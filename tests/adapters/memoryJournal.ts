import {
  sameJournalIdentity, sameJournalMetadata, type JournalCursor, type JournalRead,
} from '../../src/backend/journalFolder';

const raw = '\0journal-bytes:';
type Generation = {
  stamp?: number;
  text?: string;
  cursor: JournalCursor;
  raw: boolean;
  tail?: { stamp: number; text: string };
};

/** Keep text and raw journal bytes under the same filename, including in copied memory folders. */
export abstract class MemoryJournal {
  abstract read(name: string): string | null;
  abstract write(name: string, text: string): void;

  protected journalStamp?(name: string): number;

  private generations = new Map<string, Generation>();
  private identity = 0n;

  /** A matching stamp proves growth without comparing or flattening the accumulated text. */
  protected journalAppended(name: string, text: string, before: number): void {
    const known = this.generations.get(name);
    const stamp = this.journalStamp?.(name);
    if (stamp !== undefined && known && !known.raw && before === (known.tail?.stamp ?? known.stamp)) {
      known.tail = { stamp, text: (known.tail?.text ?? '') + text };
    }
  }

  readJournalBytes(name: string, previous?: JournalCursor): JournalRead {
    const text = this.read(name);
    if (text === null) {
      this.generations.delete(name);
      return { kind: 'missing' };
    }
    const stamp = this.journalStamp?.(name);
    const known = this.generations.get(name);
    const matches = !!known && !!previous && sameJournalIdentity(known.cursor, previous)
      && sameJournalMetadata(known.cursor, previous);
    if (known && this.matchesSnapshot(known, text, stamp) && matches) {
      return { kind: 'unchanged', cursor: known.cursor };
    }
    if (stamp !== undefined && known?.tail?.stamp === stamp) {
      const bytes = Buffer.from(known.tail.text);
      const cursor = this.cursor(stamp, known.cursor.size + bytes.length, known.cursor.ino);
      this.generations.set(name, { stamp, cursor, raw: false });
      if (matches && bytes.length) {
        return { kind: 'suffix', cursor, bytes };
      }
    }
    if (stamp === undefined && matches && known.text !== undefined
      && !text.startsWith(raw) && text.length > known.text.length && text.startsWith(known.text)) {
      return this.readUnstampedSuffix(name, text, known.cursor, known.text.length);
    }
    return this.readWhole(name, text, stamp);
  }

  // Small fixtures with plain maps can still verify growth without replaying their frames.
  private readUnstampedSuffix(name: string, text: string, previous: JournalCursor, offset: number): JournalRead {
    const bytes = Buffer.from(text.slice(offset));
    const time = previous.mtimeNs + 1n;
    const cursor = { ...previous, size: previous.size + bytes.length, mtimeNs: time, ctimeNs: time };
    this.generations.set(name, { text, cursor, raw: false });
    return { kind: 'suffix', cursor, bytes };
  }

  private matchesSnapshot(known: Generation, text: string, stamp?: number): boolean {
    return stamp === undefined ? known.text === text : known.stamp === stamp;
  }

  private readWhole(name: string, text: string, stamp?: number): JournalRead {
    const encoded = text.startsWith(raw);
    const bytes = encoded ? Buffer.from(text.slice(raw.length), 'base64') : Buffer.from(text);
    const known = this.generations.get(name);
    const cursor = known && this.matchesSnapshot(known, text, stamp)
      ? known.cursor : this.cursor(stamp ?? 0, bytes.length, ++this.identity);
    this.generations.set(name, { stamp, text: stamp === undefined ? text : undefined, cursor, raw: encoded });
    return { kind: 'whole', bytes, cursor };
  }

  private cursor(stamp: number, size: number, ino: bigint): JournalCursor {
    const time = BigInt(stamp);
    return { size, dev: 0n, ino, mtimeNs: time, ctimeNs: time };
  }

  writeJournalBytes(name: string, bytes: Uint8Array): void {
    const buffer = Buffer.from(bytes);
    const text = buffer.toString();
    this.generations.delete(name);
    this.write(name, !text.startsWith(raw) && buffer.equals(Buffer.from(text))
      ? text : raw + buffer.toString('base64'));
  }

  syncJournalFile(): void {}
}
