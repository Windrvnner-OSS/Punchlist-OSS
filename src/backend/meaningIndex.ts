import path from 'node:path';
import type { MeaningIndexStatus, MeaningModel } from '../domain/meaningSearch';
import { errorText, fail, ok } from '../domain/result';
import { type MeaningFile, type MeaningSnapshot, openMeaningFile } from './meaningFile';
import { meaningModelSpec } from './meaningModels';
import { scoreMeaning } from './meaningScores';
import { meaningSession, type MeaningCoverage, type MeaningEncoder, type MeaningRanking } from './meaningSearch';
import type { MeaningSearch } from './meaningSearch';
import type { RetryOptions } from './retry';
import { nodeFolder } from './nodeFolder';

export const MEANING_MANIFEST_VERSION = 1;

interface Manifest {
  version: typeof MEANING_MANIFEST_VERSION;
  model: MeaningModel;
  superseded?: MeaningModel;
}

interface Options {
  localPath: string;
  model: MeaningModel;
  encoder: MeaningEncoder;
  idleMs?: number;
  retry?: RetryOptions;
}

const fileName = (dealId: string, model: MeaningModel) => `meaning1-${model}-${dealId}.bin`;
const manifestName = (dealId: string) => `meaning-manifest-${dealId}.json`;

function serialQueue() {
  let pending: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const next = pending.then(run);
    pending = next.then(() => undefined, () => undefined);
    return next;
  };
}

function readManifest(folder: ReturnType<typeof nodeFolder>, dealId: string): Manifest | null {
  const text = folder.read(manifestName(dealId));
  if (text === null) return null;
  const manifest = JSON.parse(text) as Manifest | null;
  if (manifest?.version !== MEANING_MANIFEST_VERSION || !['small', 'medium'].includes(manifest.model)) {
    throw new Error('Unsupported meaning index manifest.');
  }
  if (manifest.superseded !== undefined &&
    (!['small', 'medium'].includes(manifest.superseded) || manifest.superseded === manifest.model)) {
    throw new Error('Invalid superseded meaning index model.');
  }
  return manifest;
}

function assemble(parts: readonly Float32Array[]): Float32Array {
  const vectors = new Float32Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    vectors.set(part, offset);
    offset += part.length;
  }
  return vectors;
}

function* eligibleRows(snapshot: MeaningSnapshot, ids: ReadonlySet<string>, dimensions: number) {
  for (const docId of ids) {
    const span = snapshot.spans.get(docId);
    if (span?.count) {
      yield { docId, vectors: snapshot.vectors.subarray(span.start, span.start + span.count * dimensions) };
    }
  }
}

function* splitRows(vectors: Float32Array, dimensions: number) {
  for (let start = 0; start < vectors.length; start += dimensions) {
    yield vectors.subarray(start, start + dimensions);
  }
}

class LocalMeaningIndex implements MeaningSearch {
  private readonly folder: ReturnType<typeof nodeFolder>;
  private readonly files = new Map<string, MeaningFile>();
  private readonly state = serialQueue();
  private readonly ranks = serialQueue();
  private readonly encodes = serialQueue();
  private readonly ingests = serialQueue();
  private readonly session: ReturnType<typeof meaningSession>;
  private activity = 0;
  private idle?: ReturnType<typeof setTimeout>;
  private closing?: Promise<void>;
  private pinned?: string;
  private cached?: { file: MeaningFile; snapshot: MeaningSnapshot };

  constructor(private readonly options: Options) {
    this.folder = nodeFolder(options.localPath);
    this.session = meaningSession(options.encoder, options.retry);
  }

  private checkOpen(): void {
    if (this.closing) throw Object.assign(new Error('Meaning search is closed.'), { code: 'closed' });
  }

  private async work<T>(run: () => Promise<T>): Promise<T> {
    this.checkOpen();
    clearTimeout(this.idle);
    this.activity++;
    try {
      return await run();
    } finally {
      if (--this.activity === 0 && !this.closing) {
        this.idle = setTimeout(() => {
          // A later operation or close retries encoder disposal if the idle cleanup failed.
          void this.releaseIdle().catch(() => {});
        }, this.options.idleMs ?? 60_000);
        this.idle.unref();
      }
    }
  }

  private async releaseIdle(): Promise<void> {
    const releaseRows = this.state(async () => {
      this.cached = undefined;
    });
    await Promise.all([releaseRows, this.encodes(() => this.session.dispose())]);
  }

  private async file(dealId: string, model: MeaningModel): Promise<MeaningFile> {
    const name = fileName(dealId, model);
    const existing = this.files.get(name);
    if (existing) return existing;
    const file = await openMeaningFile(path.join(this.options.localPath, name), meaningModelSpec(model).dimensions);
    this.files.set(name, file);
    return file;
  }

  private async retire(dealId: string, manifest: Manifest): Promise<Manifest> {
    if (!manifest.superseded) return manifest;
    const name = fileName(dealId, manifest.superseded);
    if (this.pinned === name) return manifest;
    const file = this.files.get(name);
    if (file) {
      if (this.cached?.file === file) this.cached = undefined;
      await file.close();
      this.files.delete(name);
    }
    const active = { version: manifest.version, model: manifest.model };
    try {
      this.folder.remove(name, true);
      this.saveManifest(dealId, active);
      return active;
    } catch {
      // A held file must not prevent reads of the published generation. Retry from the persisted marker.
      return manifest;
    }
  }

  private saveManifest(dealId: string, manifest: Manifest): void {
    this.folder.write(manifestName(dealId), JSON.stringify(manifest));
  }

  private async manifest(dealId: string): Promise<Manifest | null> {
    const manifest = readManifest(this.folder, dealId);
    return manifest && this.retire(dealId, manifest);
  }

  async needs(dealId: string, docId: string): Promise<boolean> {
    return this.state(async () => {
      this.checkOpen();
      const { model } = this.options;
      const manifest = await this.manifest(dealId);
      return manifest?.superseded === model || !(await this.file(dealId, model)).has(docId);
    });
  }

  async put(dealId: string, docId: string, batches: AsyncIterable<readonly string[]>): Promise<void> {
    await this.work(() => this.ingests(() => this.ingest(dealId, docId, batches)));
  }

  private async ingest(dealId: string, docId: string, batches: AsyncIterable<readonly string[]>): Promise<void> {
    this.checkOpen();
    const { model } = this.options;
    const vectors: Float32Array[] = [];
    for await (const batch of batches) {
      this.checkOpen();
      if (batch.length) {
        vectors.push(await this.encodes(() => this.session.encode(model, 'passage', batch, () => this.checkOpen())));
      }
    }
    await this.state(async () => {
      this.checkOpen();
      const manifest = await this.manifest(dealId);
      if (manifest?.superseded === model) throw new Error('Meaning index retirement is pending.');
      const file = await this.file(dealId, model);
      this.checkOpen();
      await file.put(docId, assemble(vectors));
      if (this.cached?.file === file) this.cached = undefined;
    });
  }

  async cover(dealId: string, coverage: MeaningCoverage): Promise<void> {
    const liveIds = new Set(coverage.docIds);
    await this.state(async () => {
      this.checkOpen();
      const { model } = this.options;
      if (!coverage.completeListing) return;
      const current = await this.manifest(dealId);
      if (current?.superseded === model) return;
      const file = await this.file(dealId, model);
      if (await file.compact(liveIds) && this.cached?.file === file) this.cached = undefined;
      if (current?.model === model || ![...liveIds].every((id) => file.has(id))) return;
      const manifest = { version: MEANING_MANIFEST_VERSION, model, superseded: current?.model } as const;
      this.saveManifest(dealId, manifest);
      await this.retire(dealId, manifest);
    });
  }

  private async pin(dealId: string, ids: ReadonlySet<string>, report: (status: MeaningIndexStatus) => void) {
    const manifest = await this.manifest(dealId);
    const model = manifest?.model ?? this.options.model;
    const file = await this.file(dealId, model);
    const candidate = manifest?.superseded === this.options.model
      ? undefined
      : await this.file(dealId, this.options.model);
    let indexed = 0;
    let embedded = 0;
    for (const id of ids) {
      if (candidate?.has(id)) indexed++;
      if (file.rowCount(id)) embedded++;
    }
    report({
      serving: manifest?.model ?? (indexed ? model : null),
      indexed,
      total: ids.size,
      unembedded: ids.size - embedded,
    });
    if (this.cached?.file !== file) {
      this.cached = undefined;
      this.cached = { file, snapshot: await file.load() };
    }
    this.pinned = fileName(dealId, model);
    return { model, snapshot: this.cached.snapshot };
  }

  async rank(dealId: string, query: string, docIds: readonly string[]): Promise<MeaningRanking> {
    const ids = new Set(docIds);
    return this.work(() => this.ranks(() => this.rankPinned(dealId, query, ids)));
  }

  private async rankPinned(dealId: string, query: string, ids: ReadonlySet<string>): Promise<MeaningRanking> {
    let status: MeaningIndexStatus = { serving: null, indexed: 0, total: ids.size, unembedded: ids.size };
    try {
      const { model, snapshot } = await this.state(() => this.pin(dealId, ids, (counts) => {
        status = counts;
      }));
      const vectors = await this.encodes(() => this.session.encode(model, 'query', [query]));
      const { dimensions } = meaningModelSpec(model);
      const rows = eligibleRows(snapshot, ids, dimensions);
      const scores = scoreMeaning([...splitRows(vectors, dimensions)], rows, dimensions);
      return { result: ok(scores), status };
    } catch (error) {
      return { result: fail({ kind: 'failed', message: errorText(error) }), status };
    } finally {
      await this.state(() => this.releasePin(dealId));
    }
  }

  private async releasePin(dealId: string): Promise<void> {
    const name = this.pinned;
    this.pinned = undefined;
    if (!name) return;
    try {
      const current = readManifest(this.folder, dealId);
      if (current?.superseded && fileName(dealId, current.superseded) === name) await this.retire(dealId, current);
    } catch {
      // The pinned result is already settled. A later operation can retry retirement from the manifest.
    }
  }

  async endIngestion(): Promise<void> {
    await this.ingests(() => this.encodes(() => this.session.dispose()));
  }

  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown(): Promise<void> {
    clearTimeout(this.idle);
    await Promise.all([this.endIngestion(), this.ranks(async () => {})]);
    await this.releaseIdle();
    await this.state(async () => {
      for (const file of this.files.values()) await file.close();
      this.files.clear();
    });
  }
}

export function openMeaningIndex(options: Options): MeaningSearch {
  return new LocalMeaningIndex(options);
}
