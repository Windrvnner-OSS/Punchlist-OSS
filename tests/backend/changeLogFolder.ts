import { Mem } from '../adapters/memRepo';

/** A PC's copy of the shared folder, with file reads and append refusals observable in the tests. */
export class ChangeLogFolder extends Mem {
  refuse = 0;
  reads: string[] = [];

  size(name: string): number {
    const text = this.files.get(name);
    return text === undefined ? -1 : Buffer.byteLength(text);
  }

  read(name: string): string | null {
    this.reads.push(name);
    return super.read(name);
  }

  append(name: string, text: string): void {
    if (this.refuse && !--this.refuse) {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    }
    super.append(name, text);
  }

  /** Mimic a disk's changing modification time even when a replacement has the same size. */
  modifiedAt(name: string): number {
    let time = 0;
    for (const char of this.files.get(name) ?? '') {
      time = (time * 31 + char.charCodeAt(0)) | 0;
    }
    return time;
  }
}
