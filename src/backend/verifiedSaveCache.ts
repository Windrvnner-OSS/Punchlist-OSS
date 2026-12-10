import { chained, expected } from '../domain/errors';
import type { nodeFolder } from './nodeFolder';
import { readSealedSave, type SealedSave } from './sealedSave';
import { hashBytes } from './verifiedDocumentBytes';

type CacheFolder = Pick<ReturnType<typeof nodeFolder>, 'list' | 'readPublishedBytes' | 'publishExclusiveBytes'>;
type Cached = { save: SealedSave } | { error: Error; name: string };

/** Private, folder-bound replay cache. Cached bytes are evidence for display, not delivery or dispatch authority. */
export class VerifiedSaveCache {
  private readonly prefix: string;
  private readonly known = new Set<string>();

  constructor(private readonly folder: CacheFolder, binding: string) {
    this.prefix = `verified-save.${hashBytes(Buffer.from(binding))}.`;
  }

  *load(): Generator<Cached> {
    for (const name of this.folder.list()) {
      if (!name.startsWith(this.prefix) || this.known.has(name)) continue;
      try {
        const bytes = this.folder.readPublishedBytes(name);
        if (!bytes) throw new Error('Verified cache entry is not readable');
        const save = readSealedSave(bytes);
        if (name !== this.name(save)) throw new Error('Verified cache entry has a different digest');
        this.known.add(name);
        yield { save };
      } catch (error) {
        yield { error: chained(`Reading verified cache ${name}`, error), name };
      }
    }
  }

  keep(save: SealedSave): void {
    const name = this.name(save);
    if (this.known.has(name)) return;
    try {
      this.folder.publishExclusiveBytes(name, save.bytes);
    } catch (error) {
      expected(error, 'EEXIST');
      const exact = this.folder.readPublishedBytes(name);
      if (!exact || !save.bytes.equals(exact)) throw chained(`Verified cache collision at ${name}`, error);
    }
    this.known.add(name);
  }

  private name(save: SealedSave) {
    return `${this.prefix}${save.sealedDigest}`;
  }
}
