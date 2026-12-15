import { candidatePairKey, type KnownMeaningScores } from './meaningSearch';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { isKind } from '../domain/errors';
import type { MeaningIndexStatus, MeaningModel } from '../domain/meaningSearch';
import { errorText, fail, ok } from '../domain/result';
import { type MeaningFile, openMeaningFile } from './meaningFile';
import { isRecordScope } from './meaningRecords';
import type { MeaningShare } from './meaningShare';
import { meaningModelSpec } from './meaningModels';
import { scoreMeaning, scorePassagePairs, splitRows } from './meaningScores';
import { meaningSession, type MeaningCoverage, type MeaningEncoder, type MeaningRanking } from './meaningSearch';
import { serialQueue, type MeaningCandidatePair, type MeaningPairScores, type MeaningSearch } from './meaningSearch';
import type { RetryOptions } from './retry';
import { nodeFolder } from './nodeFolder';
import { noted } from '../ports/errorNotes';

const MEANING_MANIFEST_VERSION = 1;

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
  shared?: () => MeaningShare | undefined;
}

const fileName = (dealId: string, model: MeaningModel) => `meaning1-${model}-${dealId}.bin`;
const manifestName = (dealId: string) => `meaning-manifest-${dealId}.json`;

function readManifest(folder: ReturnType<typeof nodeFolder>, dealId: string): Manifest | null | undefined {
  try {
    const text = folder.read(manifestName(dealId));
    if (text === null) return null;
    const manifest = JSON.parse(text) as Manifest | null;
    if (manifest?.version !== MEANING_MANIFEST_VERSION || !isModel(manifest.model)) return;
    if (manifest.superseded === undefined ||
      (isModel(manifest.superseded) && manifest.superseded !== manifest.model)) return manifest;
  } catch (error) {
    noted(error, 'reading the search manifest');
    // Recover a published generation from its verified seal when the manifest cannot be read.
  }
}

function isModel(model: unknown): model is MeaningModel {
  return model === 'small' || model === 'medium';
}

const otherModel = (model: MeaningModel): MeaningModel => model === 'small' ? 'medium' : 'small';

class LocalMeaningIndex implements MeaningSearch {
  private readonly folder: ReturnType<typeof nodeFolder>;
  private readonly files = new Map<string, MeaningFile>();
  private readonly shares = new Map<number, MeaningShare | undefined>();
  private readonly state = serialQueue();
  private readonly ranks = serialQueue();
  private readonly encodes = serialQueue();
  private readonly ingests = serialQueue();
  private readonly session: ReturnType<typeof meaningSession>;
  private activity = 0;
  private idle?: ReturnType<typeof setTimeout>;
  private closing?: Promise<void>;
  private pinned?: string;
  private cached?: MeaningFile;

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
          void this.releaseIdle().catch((error) => noted(error, 'releasing the idle search index'));
        }, this.options.idleMs ?? 60_000);
        this.idle.unref();
      }
    }
  }

  private async releaseIdle(): Promise<void> {
    const releaseRows = this.state(async () => {
      this.releaseRows();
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

  private releaseRows(): void {
    this.cached?.releaseRows();
    this.cached = undefined;
  }

  private async retire(dealId: string, manifest: Manifest): Promise<Manifest> {
    if (!manifest.superseded) return manifest;
    const name = fileName(dealId, manifest.superseded);
    if (this.pinned === name || !(await this.file(dealId, manifest.model)).generation()) return manifest;
    const active = { version: manifest.version, model: manifest.model };
    try {
      this.folder.remove(name, true);
      const file = this.files.get(name);
      if (file && this.cached === file) this.releaseRows();
      this.files.delete(name);
      this.saveManifest(dealId, active);
      return active;
    } catch (error) {
      noted(error, 'removing a retired index file');
      // A held file must not prevent reads of the published generation. Retry from the persisted marker.
      return manifest;
    }
  }

  private saveManifest(dealId: string, manifest: Manifest): void {
    this.folder.write(manifestName(dealId), JSON.stringify(manifest));
  }

  private async manifest(dealId: string): Promise<Manifest | null | undefined> {
    const manifest = readManifest(this.folder, dealId);
    if (manifest) return this.retire(dealId, manifest);
    const requested = this.options.model;
    const other = otherModel(requested);
    const requestedGeneration = (await this.file(dealId, requested)).generation();
    const otherGeneration = (await this.file(dealId, other)).generation();
    if (!requestedGeneration && !otherGeneration) return manifest;
    const model = requestedGeneration >= otherGeneration ? requested : other;
    // Only an older verified generation of an unrequested model is known to be superseded.
    const superseded = model === requested && otherGeneration && otherGeneration < requestedGeneration
      ? other : undefined;
    const recovered = { version: MEANING_MANIFEST_VERSION, model, superseded } as const;
    try {
      this.saveManifest(dealId, recovered);
    } catch (error) {
      noted(error, 'saving the recovered manifest');
      // The verified generation can still serve if the manifest cannot be rewritten yet.
    }
    return this.retire(dealId, recovered);
  }

  private shareFor(dealId: string, pass: number): MeaningShare | undefined {
    if (!this.options.shared || isRecordScope(dealId)) return;
    if (this.shares.has(pass)) return this.shares.get(pass);
    let share: MeaningShare | undefined;
    try {
      share = this.options.shared();
      share?.refresh(dealId, pass);
    } catch (error) {
      noted(error, 'opening shared meaning packs');
    }
    this.shares.set(pass, share);
    return share;
  }

  async endPass(pass: number): Promise<void> {
    this.shares.get(pass)?.endPass(pass);
    this.shares.delete(pass);
  }

  async missing(dealId: string, docIds: readonly string[], pass: number): Promise<string[]> {
    return this.state(async () => {
      this.checkOpen();
      const { model } = this.options;
      if (this.session.missing(model)) return [];
      this.shareFor(dealId, pass);
      await this.manifest(dealId);
      const indexed = await this.file(dealId, model);
      return docIds.filter((docId) => !indexed.has(docId));
    });
  }

  async needs(dealId: string, docId: string, pass: number): Promise<boolean> {
    const check = () => this.state(async () => {
      this.checkOpen();
      const { model } = this.options;
      if (this.session.missing(model)) return false;
      const share = this.shareFor(dealId, pass);
      const current = await this.manifest(dealId);
      const file = await this.file(dealId, model);
      if (file.has(docId)) return false;
      return !share || !this.adoptDocument(dealId, docId, file, share, current, pass);
    });
    return this.options.shared && !isRecordScope(dealId) ? this.ingests(check) : check();
  }

  async adopt(dealId: string, docIds: readonly string[], pass: number): Promise<string[]> {
    if (!this.options.shared || isRecordScope(dealId) || !docIds.length) return [];
    return this.ingests(() => this.state(async () => {
      this.checkOpen();
      const { model } = this.options;
      if (this.session.missing(model)) return [];
      const share = this.shareFor(dealId, pass);
      if (!share) return [];
      let current = await this.manifest(dealId);
      const file = await this.file(dealId, model);
      const adopted: string[] = [];
      for (const docId of docIds) {
        this.checkOpen();
        if (!file.has(docId) && this.adoptDocument(dealId, docId, file, share, current, pass)) {
          adopted.push(docId);
          current = undefined; // A successful write has already cleared any retirement marker for the requested tier.
        }
        // Let the worker observe close before starting the next document.
        await nextTurn();
      }
      return adopted;
    }));
  }

  private adoptDocument(
    dealId: string, docId: string, file: MeaningFile, share: MeaningShare, current: Manifest | null | undefined,
    pass: number,
  ): boolean {
    for (const candidate of share.candidates(dealId, docId, pass)) {
      const writer = file.begin(docId);
      try {
        if (!share.adopt(dealId, candidate, (vectors) => writer.append(vectors), pass)) continue;
        this.keepRequestedModel(dealId, current);
        writer.commit();
        return true;
      } catch (error) {
        noted(error, `Writing adopted meaning rows for ${docId}`);
      } finally {
        writer.cancel();
      }
    }
    return false;
  }

  async put(dealId: string, docId: string, batches: AsyncIterable<readonly string[]>): Promise<void> {
    await this.work(() => this.ingests(() => this.ingest(dealId, docId, batches)));
  }

  private async ingest(dealId: string, docId: string, batches: AsyncIterable<readonly string[]>): Promise<void> {
    this.checkOpen();
    const { model } = this.options;
    const writer = await this.state(async () => {
      const current = await this.manifest(dealId);
      this.keepRequestedModel(dealId, current);
      return (await this.file(dealId, model)).begin(docId);
    });
    try {
      for await (const batch of batches) {
        this.checkOpen();
        if (!batch.length) continue;
        const vectors = await this.encodes(() => this.session.encode(model, 'passage', batch, () => this.checkOpen()));
        this.checkOpen();
        writer.append(vectors);
      }
      this.checkOpen();
      writer.commit();
    } finally {
      writer.cancel();
    }
  }

  private keepRequestedModel(dealId: string, current: Manifest | null | undefined): void {
    if (current?.superseded === this.options.model) {
      // This model is requested again. Keep any readable rows while its replacement is built.
      this.saveManifest(dealId, { version: current.version, model: current.model });
    }
  }

  async cover(dealId: string, coverage: MeaningCoverage, pass: number): Promise<void> {
    this.checkOpen();
    // #1823: An empty eligible inventory does not authorize pruning or publishing a replacement.
    // Remove departed documents only when a complete, non-empty inventory omits them.
    if (!coverage.completeListing || !coverage.docIds.length) {
      return;
    }
    const liveIds = new Set(coverage.docIds);
    const unreadable = new Set(coverage.unreadableIds);
    await this.ingests(() => this.state(async () => {
      this.checkOpen();
      const { model } = this.options;
      const current = await this.manifest(dealId);
      const file = await this.file(dealId, model);
      this.publishShared(dealId, file, liveIds, pass);
      // A pinned scan uses stable frame offsets until scoring finishes.
      if (this.pinned === fileName(dealId, model)) return;
      const complete = [...liveIds].every((id) => file.has(id) || unreadable.has(id));
      // Keep the serving generation and candidate until the replacement covers the inventory.
      if (!complete && current?.model !== model) return;
      if (!complete) {
        await file.compact(liveIds);
        return;
      }
      if (current?.model !== model && !await this.session.available(model)) return;
      await this.publish(dealId, model, file, liveIds, current?.model);
    }));
  }

  private publishShared(dealId: string, file: MeaningFile, liveIds: ReadonlySet<string>, pass: number): void {
    const share = this.shareFor(dealId, pass);
    share?.publish(dealId, shareRecords(file, liveIds), pass);
  }

  private async publish(
    dealId: string, model: MeaningModel, file: MeaningFile, liveIds: ReadonlySet<string>, serving?: MeaningModel,
  ): Promise<void> {
    const other = otherModel(model);
    const generation = Math.max(file.generation(), (await this.file(dealId, other)).generation());
    await file.compact(liveIds);
    if (serving !== model || !file.generation()) file.markComplete(generation + 1);
    const superseded = this.folder.list().includes(fileName(dealId, other)) ? other : undefined;
    const manifest = { version: MEANING_MANIFEST_VERSION, model, superseded } as const;
    if (serving !== model || superseded) this.saveManifest(dealId, manifest);
    await this.retire(dealId, manifest);
  }

  private async pin(dealId: string) {
    const manifest = await this.manifest(dealId);
    const model = manifest?.model ?? this.options.model;
    const file = await this.file(dealId, model);
    if (manifest === undefined) return { model };
    if (this.cached !== file) {
      this.releaseRows();
      this.cached = file;
    }
    this.pinned = fileName(dealId, model);
    return { model, file, manifest };
  }

  private async rankRows(dealId: string, ids: ReadonlySet<string>, report: (status: MeaningIndexStatus) => void) {
    const { model, file, manifest } = await this.pin(dealId);
    const candidate = await this.file(dealId, this.options.model);
    let indexed = 0;
    let embedded = 0;
    for (const id of ids) {
      if (candidate.has(id)) indexed++;
      if (file?.rowCount(id)) embedded++;
    }
    report({
      serving: manifest?.model ?? (manifest === null && indexed ? model : null),
      indexed,
      total: ids.size,
      unembedded: ids.size - embedded,
    });
    return { model, rows: file?.rows(ids) ?? [] };
  }

  scoreCandidatePairs(
    dealId: string, pairs: readonly MeaningCandidatePair[], known?: KnownMeaningScores,
  ): Promise<MeaningPairScores> {
    return this.work(() => this.ranks(async () => {
      try {
        return await this.state(async () => {
          const { model, file } = await this.pin(dealId);
          const existing = known?.get(model);
          const missing = existing ? pairs.filter((pair) => !existing.has(candidatePairKey(pair))) : pairs;
          const scores = file
            ? scorePassagePairs(missing, (ids) => file.rows(ids), meaningModelSpec(model).dimensions)
            : new Map<string, number>();
          return { model, scores };
        });
      } finally {
        await this.state(() => this.releasePin(dealId));
      }
    }));
  }

  async rank(dealId: string, query: string, docIds: readonly string[]): Promise<MeaningRanking> {
    const ids = new Set(docIds);
    return this.work(() => this.ranks(() => this.rankPinned(dealId, query, ids)));
  }

  private async rankPinned(dealId: string, query: string, ids: ReadonlySet<string>): Promise<MeaningRanking> {
    let status: MeaningIndexStatus = { serving: null, indexed: 0, total: ids.size, unembedded: ids.size };
    try {
      const { model, rows } = await this.state(() => this.rankRows(dealId, ids, (counts) => {
        status = counts;
      }));
      const vectors = await this.encodes(() => this.session.encode(model, 'query', [query]));
      const { dimensions } = meaningModelSpec(model);
      const scores = scoreMeaning([...splitRows(vectors, dimensions)], rows, dimensions);
      const missing = this.session.missingError(this.options.model);
      return {
        result: ok(scores), status,
        ...(missing !== undefined && { missingReplacement: errorText(missing) }),
      };
    } catch (error) {
      const missingModel = isKind(error, 'missingModel');
      return {
        result: fail({ kind: 'failed', message: errorText(error) }),
        status,
        ...(missingModel && { missingModel }),
      };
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
    } catch (error) {
      noted(error, 'retiring a pinned index file');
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
      this.files.clear();
      for (const [pass, share] of this.shares) share?.endPass(pass);
      this.shares.clear();
    });
  }
}

function* shareRecords(file: MeaningFile, docIds: ReadonlySet<string>) {
  for (const docId of docIds) yield { docId, file };
}

export function openMeaningIndex(options: Options): MeaningSearch {
  return new LocalMeaningIndex(options);
}
