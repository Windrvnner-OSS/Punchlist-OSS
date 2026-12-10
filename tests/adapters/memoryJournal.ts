import {
  sameJournalIdentity, sameJournalMetadata, type JournalCursor, type JournalRead,
} from '../../src/backend/journalFolder';

const raw = '\0journal-bytes:';

/** Keep text and raw journal bytes under the same filename, including in copied memory folders. */
export abstract class MemoryJournal {
  abstract read(name: string): string | null;
  abstract write(name: string, text: string): void;

  private generations = new Map<string, { text: string; cursor: JournalCursor }>();
  private stamp = 0n;

  readJournalBytes(name: string, previous?: JournalCursor): JournalRead {
    const text = this.read(name);
    if (text === null) {
      this.generations.delete(name);
      return { kind: 'missing' };
    }
    const known = this.generations.get(name);
    if (known?.text === text && previous && sameJournalIdentity(known.cursor, previous)
      && sameJournalMetadata(known.cursor, previous)) {
      return { kind: 'unchanged', cursor: known.cursor };
    }
    const canReadSuffix = known && previous && known.cursor === previous
      && !text.startsWith(raw) && text.startsWith(known.text) && text.length > known.text.length;
    if (canReadSuffix) {
      const bytes = Buffer.from(text.slice(known.text.length));
      const cursor = { ...previous, size: previous.size + bytes.length, mtimeNs: ++this.stamp, ctimeNs: this.stamp };
      this.generations.set(name, { text, cursor });
      return { kind: 'suffix', bytes, cursor };
    }
    const bytes = text.startsWith(raw) ? Buffer.from(text.slice(raw.length), 'base64') : Buffer.from(text);
    const cursor = known?.text === text ? known.cursor
      : { size: bytes.length, dev: 0n, ino: ++this.stamp, ctimeNs: this.stamp, mtimeNs: this.stamp };
    this.generations.set(name, { text, cursor });
    return { kind: 'whole', bytes, cursor };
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
