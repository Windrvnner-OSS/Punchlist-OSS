import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { noted } from '../ports/errorNotes';
import { chained, isKind } from '../domain/errors';
import type { MeaningModel } from '../domain/meaningSearch';
import { beginSha256, type Sha256Digest } from '../domain/sha256';
import { nodeFolder } from './nodeFolder';
import { dealFileScope } from './ownFile';
import type { LockableFolder } from './folder';
import { wordFileScope } from './wordJournal';
import { withPublishedFile } from './publishedBytes';
import { temporaryFileName } from './temporaryFile.mjs';
import type { MeaningFile } from './meaningFile';
import {
  BLOCK_BYTES, type DirectoryEntry, ShortRead, readAll, readDirectory, strictRecord, writeAll, writeDirectory,
} from './meaningFrames';
import { validVectors } from './meaningSearch';

export const MEANING_SHARE_FORMAT = 1;
const PACK_BYTES = 64 * 1024 * 1024;
const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT;
const LITTLE_ENDIAN = os.endianness() === 'LE';
const NAME_TAIL = /^([a-f0-9]{64})-[a-f0-9]{8}(?:[- ._(][^/]*)?\.bin(?:[- ._(][^/]*)?$/;

const directorySchema = z.object({
  format: z.number(),
  dealId: z.string(),
  tier: z.string(),
  key: z.string(),
  dimensions: z.number(),
  docs: z.array(z.object({
    docId: z.string().min(1),
    offset: z.number().int().nonnegative(),
    length: z.number().int().positive(),
    rows: z.number().int().positive(),
  })),
});

type Identity = Omit<z.infer<typeof directorySchema>, 'docs'>;
type CandidateIndex = Map<string, Candidate[]>;

type Failures = { directory?: true; pack?: true; ids: Set<string> };
type PassSnapshot = { dealId: string; found: CandidateIndex; io: Map<string, Failures> };

class PackChanged extends Error {}
class LocalWriteError extends Error {}

function failureKind(error: unknown): 'content' | 'io' {
  const system = error as NodeJS.ErrnoException | null;
  if (isKind(error, ShortRead, PackChanged) || typeof system?.errno === 'number') return 'io';
  return system?.code && Object.hasOwn(os.constants.errno, system.code) ? 'io' : 'content';
}

function failuresFor(failures: Map<string, Failures>, key: string): Failures {
  const failed = failures.get(key) ?? { ids: new Set<string>() };
  failures.set(key, failed);
  return failed;
}

class PackCache {
  readonly directories = new Map<string, { dealId: string; version: string; docs: DirectoryEntry[] }>();
  readonly checked = new Map<string, string>();
  readonly failed = new Map<string, Map<string, Failures>>();
}

const folderCaches = new Map<string, PackCache>();

function cacheFor(folder: string): PackCache {
  const root = path.resolve(folder);
  const cache = folderCaches.get(root) ?? new PackCache();
  folderCaches.set(root, cache);
  return cache;
}

export interface Candidate {
  readonly name: string;
  readonly hash: string;
  readonly version: string;
  readonly entry: Readonly<DirectoryEntry>;
}

export interface ShareRecord {
  docId: string;
  file: MeaningFile;
}

function usePack<T>(file: string, use: (fd: number, stat: fs.BigIntStats) => T): T {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  return withPublishedFile(file, flags, undefined, (fd) => {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Invalid meaning pack file: ${file}`);
    }
    return use(fd, stat);
  });
}

function hashBytes(
  fd: number, length: number, block: Buffer, start = 0, hash: Sha256Digest = beginSha256(),
): Sha256Digest {
  for (let offset = start; offset < length; offset += block.length) {
    const size = Math.min(length - offset, block.length);
    readAll(fd, block, size, offset);
    hash.update(block.subarray(0, size));
  }
  return hash;
}

/** Line endings differ between checkouts, so the same release must give the same key (#2466). */
export function meaningShareKey(modelFolder: string): string {
  const text = fs.readFileSync(path.join(modelFolder, 'SHA256SUMS'), 'utf8').replace(/\r\n/g, '\n');
  const hash = beginSha256();
  hash.update(text);
  hash.update(String(MEANING_SHARE_FORMAT));
  return hash.digest('hex', 16);
}

function version({ dev, ino, size, mtimeNs, ctimeNs }: fs.BigIntStats): string {
  return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

function directoryEntries(fd: number, size: number, identity: Identity, block: Buffer): DirectoryEntry[] {
  const { start, value } = readDirectory(fd, size, block);
  const parsed = directorySchema.safeParse(value);
  if (!parsed.success) throw chained('Invalid meaning pack directory range or fields', parsed.error);
  const { docs, ...fields } = parsed.data;
  if (fields.format !== identity.format || fields.dealId !== identity.dealId || fields.key !== identity.key ||
    fields.tier !== identity.tier || fields.dimensions !== identity.dimensions) {
    throw new Error('Invalid meaning pack directory identity.');
  }
  let end = 0;
  const ids = new Set<string>();
  for (const entry of [...docs].sort((left, right) => left.offset - right.offset)) {
    if (ids.has(entry.docId) || entry.offset !== end || entry.length > start - entry.offset) {
      throw new Error('Invalid meaning pack directory range or duplicate ID.');
    }
    ids.add(entry.docId);
    end = entry.offset + entry.length;
  }
  if (end !== start || !docs.length) throw new Error('Invalid meaning pack directory range.');
  return docs;
}

type PackRecord = ShareRecord & { rows: number; length: number };

function* packRecords(records: Iterable<ShareRecord>, covered: (docId: string) => boolean): Iterable<PackRecord[]> {
  let pack: PackRecord[] = [];
  let bytes = 0;
  const ids = new Set<string>();
  for (const record of records) {
    const { docId, file } = record;
    if (ids.has(docId) || covered(docId)) continue;
    const rows = file.rowCount(docId);
    const length = file.recordBytes(docId);
    if (!rows || !length) continue;
    if (bytes + length > PACK_BYTES && pack.length) {
      yield pack;
      pack = [];
      bytes = 0;
    }
    ids.add(docId);
    pack.push({ ...record, rows, length });
    bytes += length;
  }
  if (pack.length) yield pack;
}

function stagePack(fd: number, records: PackRecord[], identity: Identity, block: Buffer): string {
  const hash = beginSha256();
  let offset = 0;
  const docs = records.map(({ docId, file, rows, length }) => {
    const entry = { docId, rows, length, offset };
    file.copyRecord(docId, (bytes) => {
      writeAll(fd, bytes);
      hash.update(bytes);
      offset += bytes.length;
    }, block);
    if (offset !== entry.offset + length) throw new Error(`Meaning record changed while publishing ${docId}.`);
    return entry;
  });
  writeDirectory(fd, offset, { ...identity, docs });
  const end = fs.fstatSync(fd).size;
  hashBytes(fd, end, block, offset, hash);
  fs.fsyncSync(fd);
  return hash.digest();
}

export class MeaningShare {
  private readonly folder: ReturnType<typeof nodeFolder>;
  private readonly snapshots = new Map<number, PassSnapshot>();
  private readonly cache: PackCache;
  private readonly rowBytes: number;

  constructor(
    private readonly folderPath: string, private readonly tier: MeaningModel,
    private readonly key: string, private readonly dimensions: number,
  ) {
    this.rowBytes = dimensions * FLOAT_BYTES;
    if (!Number.isInteger(this.rowBytes) || this.rowBytes <= 0 || this.rowBytes > BLOCK_BYTES) {
      throw new Error('Invalid meaning pack dimensions.');
    }
    this.folder = nodeFolder(folderPath);
    this.cache = cacheFor(folderPath);
  }

  private identity(dealId: string): Identity {
    return { format: MEANING_SHARE_FORMAT, dealId, tier: this.tier, key: this.key, dimensions: this.dimensions };
  }

  private prefix(dealId: string): string {
    return `meaning-pack${MEANING_SHARE_FORMAT}-${this.tier}-${this.key}-${dealFileScope(dealId)}-`;
  }

  private loadPack(name: string, hash: string, identity: Identity, snapshot: PassSnapshot, block: Buffer): void {
    let current: string | undefined;
    try {
      usePack(path.join(this.folderPath, name), (fd, stat) => {
        current = version(stat);
        const content = this.cache.failed.get(name);
        if (content && !content.has(current)) this.cache.failed.delete(name);
        if (content?.get(current)?.directory) return;
        const cached = this.cache.directories.get(name);
        const docs = cached?.version === current && cached.dealId === identity.dealId
          ? cached.docs : directoryEntries(fd, Number(stat.size), identity, block);
        if (docs !== cached?.docs) {
          this.cache.directories.set(name, { dealId: identity.dealId, version: current, docs });
        }
        for (const entry of docs) {
          const candidates = snapshot.found.get(entry.docId) ?? [];
          candidates.push({ name, hash, entry, version: current });
          snapshot.found.set(entry.docId, candidates);
        }
      });
    } catch (error) {
      this.rememberFailure(snapshot, name, current, error).directory = true;
      noted(error, `Reading the meaning pack directory in ${name}`);
    }
  }

  refresh(dealId: string, pass: number): void {
    if (this.snapshots.has(pass)) return;
    const snapshot: PassSnapshot = { dealId, found: new Map(), io: new Map() };
    this.snapshots.set(pass, snapshot);
    const prefix = this.prefix(dealId);
    const identity = this.identity(dealId);
    const block = Buffer.allocUnsafe(BLOCK_BYTES);
    try {
      const names = fs.readdirSync(this.folderPath).sort();
      this.dropVanished(prefix, new Set(names));
      for (const name of names) {
        if (!name.startsWith(prefix)) continue;
        const hash = NAME_TAIL.exec(name.slice(prefix.length))?.[1];
        if (hash) this.loadPack(name, hash, identity, snapshot, block);
      }
    } catch (error) {
      noted(error, `Listing meaning packs at ${this.folderPath}`);
    }
  }

  private dropVanished(prefix: string, names: ReadonlySet<string>): void {
    for (const cache of [this.cache.directories, this.cache.checked, this.cache.failed]) {
      for (const name of cache.keys()) {
        if (name.startsWith(prefix) && !names.has(name)) cache.delete(name);
      }
    }
  }

  endPass(pass: number): void {
    this.snapshots.delete(pass);
  }

  candidates(dealId: string, docId: string, pass: number): Candidate[] {
    const snapshot = this.snapshots.get(pass);
    if (snapshot?.dealId !== dealId) return [];
    return snapshot.found.get(docId)?.filter((candidate) => this.available(snapshot, candidate)) ?? [];
  }

  private available(snapshot: PassSnapshot, candidate: Candidate): boolean {
    const { name, version: initial, entry } = candidate;
    const transient = snapshot.io.get(name);
    const content = this.cache.failed.get(name)?.get(initial);
    return ![transient, content].some((failure) =>
      failure?.directory || failure?.pack || failure?.ids.has(entry.docId));
  }

  private rememberFailure(
    snapshot: PassSnapshot, name: string, initial: string | undefined, error: unknown,
  ): Failures {
    if (initial === undefined || failureKind(error) === 'io') return failuresFor(snapshot.io, name);
    const rejected = this.cache.failed.get(name) ?? new Map<string, Failures>();
    this.cache.failed.set(name, rejected);
    return failuresFor(rejected, initial);
  }

  publish(dealId: string, records: Iterable<ShareRecord>, pass: number): void {
    for (const pack of packRecords(records, (id) => this.candidates(dealId, id, pass).length > 0)) {
      const temporary = temporaryFileName(path.join(pack[0].file.workFolder, 'meaning-pack.bin'));
      let created = false;
      try {
        // The pack is placed in the shared folder as it is, so it takes the ordinary mode other accounts can read.
        const hash = withPublishedFile(temporary, 'wx+', undefined, (fd) => {
          created = true;
          return stagePack(fd, pack, this.identity(dealId), Buffer.allocUnsafe(BLOCK_BYTES));
        });
        const name = `${this.prefix(dealId)}${hash}-${randomBytes(4).toString('hex')}.bin`;
        this.place(name, temporary, hash);
      } catch (error) {
        noted(error, `Publishing a meaning pack for ${dealId}`);
      } finally {
        try {
          if (created) fs.rmSync(temporary, { force: true });
        } catch (error) {
          noted(error, `Removing local temporary meaning pack ${temporary}`);
        }
      }
    }
  }

  private place(name: string, temporary: string, hash: string): void {
    try {
      this.folder.publishExclusiveFile(name, temporary);
    } catch (error) {
      if (isKind(error, 'EEXIST')) throw error;
      try {
        this.checkPlacement(name, hash);
      } catch (verification) {
        noted(verification, `Verifying meaning pack placement at ${name}`);
        throw error;
      }
      noted(error, `Publishing meaning pack ${name} after all bytes landed`);
    }
  }

  private checkPlacement(name: string, hash: string): void {
    usePack(path.join(this.folderPath, name), (fd, stat) => {
      if (hashBytes(fd, Number(stat.size), Buffer.allocUnsafe(BLOCK_BYTES)).digest() !== hash) {
        throw new Error('Placed meaning pack checksum does not match.');
      }
      this.checkVersion(path.join(this.folderPath, name), fd, version(stat));
    });
  }

  private checkVersion(file: string, fd: number, initial: string): void {
    const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!current?.isFile() || version(current) !== initial || version(fs.fstatSync(fd, { bigint: true })) !== initial) {
      throw new PackChanged(`Meaning pack changed during verification: ${file}`);
    }
  }

  adopt(dealId: string, candidate: Candidate, into: (vectors: Float32Array) => void, pass: number): boolean {
    const snapshot = this.snapshots.get(pass);
    const { name, entry, version: initial } = candidate;
    if (!snapshot || !this.candidates(dealId, entry.docId, pass).includes(candidate)) return false;
    const file = path.join(this.folderPath, name);
    const block = Buffer.allocUnsafe(BLOCK_BYTES);
    let verified = false;
    try {
      usePack(file, (fd, stat) => {
        if (version(stat) !== initial) {
          if (this.cache.directories.get(name)?.version === initial) this.cache.directories.delete(name);
          throw new PackChanged(`Meaning pack changed: ${file}`);
        }
        this.verifyPack(file, fd, Number(stat.size), candidate, initial, block);
        verified = true;
        this.copyValidated(file, fd, initial, entry, block, (vectors) => {
          try {
            into(vectors);
          } catch (error) {
            throw new LocalWriteError('Writing validated meaning rows', { cause: error });
          }
        });
      });
      return true;
    } catch (error) {
      if (error instanceof LocalWriteError) throw error.cause;
      const failed = this.rememberFailure(snapshot, name, initial, error);
      if (verified) failed.ids.add(entry.docId);
      else failed.pack = true;
      noted(error, `Adopting ${entry.docId} from meaning pack ${name}`);
      return false;
    }
  }

  private verifyPack(
    file: string, fd: number, size: number, candidate: Candidate, initial: string, block: Buffer,
  ): void {
    const checked = this.cache.checked.get(candidate.name);
    if (checked === initial) return;
    const valid = hashBytes(fd, size, block).digest() === candidate.hash;
    this.checkVersion(file, fd, initial);
    if (!valid) throw new Error(`Invalid meaning pack checksum: ${file}`);
    this.cache.checked.set(candidate.name, initial);
  }

  private copyValidated(
    file: string, fd: number, initial: string, entry: DirectoryEntry, block: Buffer,
    into: (vectors: Float32Array) => void,
  ): void {
    const vectors = (bytes: Buffer) => {
      if (!LITTLE_ENDIAN) bytes.swap32();
      return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / FLOAT_BYTES);
    };
    strictRecord(fd, entry, this.rowBytes, block, (bytes) => {
      if (!validVectors(vectors(bytes), this.dimensions)) throw new Error('Meaning record contains invalid vectors.');
    });
    this.checkVersion(file, fd, initial);
    strictRecord(fd, entry, this.rowBytes, block, (bytes) => into(vectors(bytes)));
    this.checkVersion(file, fd, initial);
  }
}

/** Sweep derived files on purge (including startup replay) and before each indexing pass (#2466). */
export function sweepPurgedSearch(shared: LockableFolder, local: LockableFolder, dealId: string): void {
  const scope = dealFileScope(dealId);
  const wordsMatch = (name: string) => wordFileScope(name) === scope;
  sweepSearchFiles(local, wordsMatch, dealId);
  sweepSearchFiles(shared, (name) => wordsMatch(name) || meaningPackScope(name) === scope, dealId);
}

function meaningPackScope(name: string): string | undefined {
  return /^meaning-pack1-[^-]+-[^-]+-([A-Za-z0-9_]+)-/.exec(name)?.[1];
}

function sweepSearchFiles(folder: LockableFolder, matches: (name: string) => boolean, dealId: string): void {
  let names: string[];
  try {
    names = folder.list();
  } catch (error) {
    noted(error, `listing search files for purged deal ${dealId}`);
    return;
  }
  for (const name of names) {
    if (!matches(name)) continue;
    try {
      folder.remove(name);
    } catch (error) {
      noted(error, `removing search file ${name} for purged deal ${dealId}`);
    }
  }
}
