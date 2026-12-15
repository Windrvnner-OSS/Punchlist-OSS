import { control } from '../control';
import type { ListingFailure } from './roomListing';
import fs from 'node:fs';
import type { DocRecord, Listed } from './documents';
import { insideRoot } from './insideRoot';
import { ingestMeaning, windowsFromUnits } from './meaningIngest';
import { nextMeaningPass, type MeaningCoverage, type MeaningSearch } from './meaningSearch';
import { ATTACHED } from './roomPath';
import { noted } from '../ports/errorNotes';

type Listing = Map<string, Set<string>>;
export type MeaningReads = Map<string, boolean>;

type ReadFolder = { folder: { path: string }; files: Listed[]; shut: string[] };

interface Options {
  search?: MeaningSearch;
  isPurgedDeal?: (dealId: string) => boolean;
  sweepPurgedSearch?: (dealId: string) => void;
  attachments: string;
  inventory(dealId: string): DocRecord[];
  folders(dealId: string): Promise<string[]>;
  foldersNow?(dealId: string): readonly string[] | null;
  print(dealId: string, folder: string): string | undefined;
  fingerprint(files: Listed[]): string;
  list(dealId: string, folder: string, errors: ListingFailure[]): Promise<Listed[]>;
}

// #1823: One content id can have several copies. A readable copy wins over another copy's read failure.
export function noteMeaningRead(reads: MeaningReads, docId: string, readable: boolean): void {
  reads.set(docId, readable || reads.get(docId) === true);
}

/**
 * #1823: The first attached copy whose bytes match the recorded hash. `unread.value` is set when a copy exists but
 * cannot be read (locked), so the document is not reported as missing.
 */
export function findMatchingAttachment<Place extends { folder: string }>(
  places: readonly Place[],
  match: (place: Place, failed: { code?: string }) => string | null,
  unread?: { value: boolean },
): { place: Place; at: string } | undefined {
  for (const place of places) {
    if (place.folder !== ATTACHED) continue;
    const failure: { code?: string } = {};
    const at = match(place, failure);
    if (unread && failure.code !== undefined && failure.code !== 'ENOENT') unread.value = true;
    if (at) return { place, at };
  }
  return undefined;
}

export class DocumentMeaning {
  private readonly attaching = new Map<string, number>();

  constructor(private readonly options: Options) {}

  beginPass(_dealId: string): number {
    return nextMeaningPass();
  }

  async endPass(pass: number): Promise<void> {
    try {
      await this.options.search?.endPass(pass);
    } catch (error) {
      noted(error, 'ending the search indexing pass');
    }
  }

  /** The documents among `docIds` that need indexing, asked once for all of them (#2275). */
  async missing(dealId: string, docIds: readonly string[], pass: number): Promise<string[]> {
    try {
      return await this.options.search?.missing(dealId, docIds, pass) ?? [];
    } catch (error) {
      noted(error, 'asking which documents need indexing');
      return []; // A worker that cannot answer can be retried on the next scheduled look.
    }
  }

  async needs(dealId: string, docId: string, pass: number): Promise<boolean> {
    try {
      return await this.options.search?.needs(dealId, docId, pass) ?? false;
    } catch (error) {
      noted(error, 'asking whether a document needs indexing');
      return false; // A worker that cannot answer can be retried on the next scheduled look.
    }
  }

  async end(): Promise<void> {
    try {
      await this.options.search?.endIngestion();
    } catch (error) {
      noted(error, 'ending the search ingestion');
      // A local index failure does not interrupt word indexing.
    }
  }

  private hasListedPlace(doc: DocRecord, listed: Listing): boolean {
    return [doc, ...(doc.copies ?? [])].some((place) => {
      if (place.folder !== ATTACHED) return listed.get(place.folder)?.has(place.rel);
      const at = insideRoot(this.options.attachments, place.rel);
      return at !== null && fs.existsSync(at);
    });
  }

  private async publish(dealId: string, folders: Set<string>, listed: Listing, pass: number, unreadableIds?: string[]) {
    const { search, foldersNow, inventory } = this.options;
    if (!search || this.attaching.has(dealId)) return;
    const current = foldersNow?.(dealId);
    const sameFolders = !current || (current.length === folders.size && current.every((folder) => folders.has(folder)));
    try {
      const docs = inventory(dealId);
      await this.cover(search, dealId, {
        docIds: docs.map((doc) => doc.docId),
        unreadableIds,
        completeListing: sameFolders && listed.size === folders.size
          && docs.every((doc) => this.hasListedPlace(doc, listed)),
      }, pass);
    } catch (error) {
      noted(error, 'covering the documents for search');
      // Keep the published index and retry coverage on the next ordinary look.
    }
  }

  private async cover(search: MeaningSearch, dealId: string, coverage: MeaningCoverage, pass: number): Promise<void> {
    if (this.options.isPurgedDeal?.(dealId)) return;
    try {
      await search.cover(dealId, coverage, pass);
    } finally {
      // A cover already sent to the worker can finish after this PC applies a purge.
      if (this.options.isPurgedDeal?.(dealId)) this.options.sweepPurgedSearch?.(dealId);
    }
  }

  private async confirmFolder(dealId: string, folder: string, expected?: string): Promise<Set<string> | undefined> {
    if (!expected) return;
    const errors: ListingFailure[] = [];
    const files = await this.options.list(dealId, folder, errors);
    if (!errors.length && files.length && this.options.fingerprint(files) === expected) {
      return new Set(files.map((file) => file.rel));
    }
  }

  async settle(
    dealId: string, found: readonly ReadFolder[], reads: MeaningReads, pass: number, current: () => boolean,
  ) {
    if (!this.options.search) return;
    try {
      if (!current()) return;
      const folders = new Set(await this.options.folders(dealId));
      const listed: Listing = new Map();
      const read = new Map(found.map((entry) => [entry.folder.path, entry]));
      for (const folder of folders) {
        const entry = read.get(folder);
        if (entry?.shut.length) continue;
        const expected = entry ? this.options.fingerprint(entry.files) : this.options.print(dealId, folder);
        const paths = await this.confirmFolder(dealId, folder, expected);
        if (paths) listed.set(folder, paths);
      }
      const unreadableIds = [...reads].flatMap(([docId, readable]) => readable ? [] : [docId]);
      if (current()) await this.publish(dealId, folders, listed, pass, unreadableIds);
    } catch (error) {
      noted(error, 'checking what the folders listed');
      // Leave inventory pending if the deal's folders cannot be checked.
    } finally {
      await this.end();
    }
  }

  async recheck(dealId: string, folders: Set<string>, hasPrevious: boolean, pass: number) {
    const { search } = this.options;
    const listed: Listing = new Map();
    const missing = new Set<string>();
    const inventory = search ? this.options.inventory(dealId) : [];
    const needed = await this.pending(dealId, inventory.map((doc) => doc.docId), pass);
    for (const doc of inventory) {
      if (!needed.has(doc.docId)) continue;
      for (const place of [doc, ...(doc.copies ?? [])]) missing.add(place.folder);
    }
    return {
      known: hasPrevious || (!folders.size && !!inventory.length),
      missing,
      listed(folder: string, files: Listed[], closed: readonly string[]) {
        if (search && !closed.length) listed.set(folder, new Set(files.map((file) => file.rel)));
      },
      publish: () => this.publish(dealId, folders, listed, pass),
    };
  }

  private async pending(dealId: string, docIds: readonly string[], pass: number): Promise<Set<string>> {
    const { search } = this.options;
    if (!search) return new Set();
    const missing = await this.missing(dealId, docIds, pass);
    const needed = new Set(missing);
    const size = control.limits.meaningIngestBatch;
    try {
      for (let offset = 0; offset < missing.length; offset += size) {
        const adopted = await search.adopt(dealId, missing.slice(offset, offset + size), pass);
        for (const docId of adopted) needed.delete(docId);
      }
    } catch (error) {
      noted(error, 'adopting the missing documents for search');
    }
    return needed;
  }

  async ingest(dealId: string, docId: string, units: readonly string[] | undefined, pass: number): Promise<void> {
    const { search } = this.options;
    if (search && units) await ingestMeaning(search, dealId, docId, windowsFromUnits(units), pass);
  }

  async attach<T>(dealId: string, run: (pass: number) => Promise<T>): Promise<T> {
    const pass = this.beginPass(dealId);
    if (!this.options.search) return run(pass);
    this.attaching.set(dealId, (this.attaching.get(dealId) ?? 0) + 1);
    try {
      return await run(pass);
    } finally {
      const remaining = (this.attaching.get(dealId) ?? 1) - 1;
      if (remaining) this.attaching.set(dealId, remaining);
      else this.attaching.delete(dealId);
      await this.endPass(pass);
      await this.end();
    }
  }
}

/** #1823: A size change during copying means the bytes do not represent the listing used for publication. */
export function meaningListingChanged(search: MeaningSearch | undefined, read: number, listed: number): boolean {
  return !!search && read !== listed;
}
