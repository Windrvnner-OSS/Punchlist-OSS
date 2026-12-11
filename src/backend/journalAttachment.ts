import type { EffectEvidence } from './streamDelivery';
import type { FollowUpOutcome } from '../ports/conversations';
import fs from 'node:fs';
import path from 'node:path';
import { control } from '../control';
import { expected, isKind } from '../domain/errors';
import { sha256 } from '../domain/sha256';
import type { DocLine } from './documents';
import { insideRoot } from './insideRoot';
import { nodeFolder } from './nodeFolder';
import { doubled } from './retry';
import { ATTACHED } from './roomPath';
import { noted } from '../ports/errorNotes';
import { sealedPayload, type SealedSave } from './sealedSave';
import { waitForSavePoll } from './streamDelivery';

export function attachmentPayload(line: DocLine, bytes: Uint8Array) {
  return Buffer.concat([Buffer.from(JSON.stringify(line) + '\n'), bytes]);
}

export function journalObservation(save: SealedSave) {
  const payload = sealedPayload(save);
  const end = payload.indexOf(10);
  const line = JSON.parse(payload.toString('utf8', 0, end < 0 ? payload.length : end)) as DocLine;
  if (line?.v !== 1 || typeof line.docId !== 'string' || typeof line.at !== 'string') {
    throw new Error('Invalid document observation');
  }
  return { line, bytes: end < 0 ? undefined : payload.subarray(end + 1) };
}

function placeAttachment(folder: ReturnType<typeof nodeFolder>, file: string, bytes: Buffer): boolean {
  const name = path.basename(file);
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) return false;
  const existing = folder.readPublishedBytes(name);
  if (existing !== null) {
    const exact = existing.equals(bytes);
    if (exact) folder.releaseWriterFlush(name);
    return exact;
  }
  try {
    folder.publishExclusiveBytes(name, bytes);
  } catch (error) {
    if (!isKind(error, 'EEXIST')) throw error;
    expected(error, 'EEXIST');
  }
  const exact = folder.readPublishedBytes(name)?.equals(bytes) === true;
  if (exact) folder.releaseWriterFlush(name);
  return exact;
}

/** Peer-authored locations must not redirect a materialization outside the attachment tree. */
function assertAttachmentParents(root: string, file: string) {
  let directory = path.dirname(file);
  const boundary = path.resolve(root);
  for (;;) {
    const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new Error(`Attachment parent is not a directory: ${directory}`);
    if (directory === boundary) return;
    directory = path.dirname(directory);
  }
}

function locationHint(at: string) {
  return nodeFolder(path.dirname(at)).publishedHint(path.basename(at));
}

/** Never overwrite the recorded path. A conflict copy has a stable name across readers and restarts. */
function materializeAttachment(
  root: string, save: SealedSave, line: DocLine, bytes: Buffer,
  folderFor: (directory: string) => ReturnType<typeof nodeFolder>,
) {
  if (line.folder !== ATTACHED || !line.rel || sha256(bytes) !== line.hash) {
    throw new Error('Attachment bytes do not match the document observation');
  }
  const target = insideRoot(root, line.rel);
  if (!target) throw new Error('Attachment path is outside the shared attachments folder');
  assertAttachmentParents(root, target);
  const folder = folderFor(path.dirname(target));
  if (placeAttachment(folder, target, bytes)) return { rel: line.rel, at: target };
  const suffix = path.extname(target);
  for (let index = 0; ; index++) {
    const id = index ? `${save.sealedDigest}-${index}` : save.sealedDigest;
    const alternate = path.join(path.dirname(target), id + suffix);
    if (placeAttachment(folder, alternate, bytes)) {
      return { rel: path.relative(root, alternate).split(path.sep).join('/'), at: alternate };
    }
  }
}

export type AttachmentJob = (line: DocLine, at: string) => Promise<void>;
type AttachmentJobOptions = {
  root: string;
  installId: string;
  owns: () => boolean;
  ready: () => boolean;
  refresh?: (scope: string) => void;
  stopping?: AbortSignal;
  recover?: (dealId: string, line: DocLine, at: string, bytes: Buffer) => Promise<void>;
};
type Stream = import('./sharedFirstStream').SharedFirstStream;

/** A rejected idempotent job can be retried. An interrupted claim has no such proof. */
async function runAttachmentIndex(run: () => Promise<void>): Promise<FollowUpOutcome> {
  try {
    await run();
    return { kind: 'applied' };
  } catch (cause) {
    return { kind: 'refused', cause };
  }
}

/** Project verified files on any PC, but dispatch an original indexing job only from its saving install. */
export class JournalAttachments {
  private readonly folders = new Map<string, ReturnType<typeof nodeFolder>>();
  private readonly active = new Map<string, { scope: string; work: Promise<unknown> }>();
  private readonly held = new Map<string, Map<string, { save: SealedSave; log: Stream }>>();
  private readonly retry = new Set<string>();
  private readonly tries = new Map<string, Map<string, number>>();
  private readonly passes = new Set<string>();
  private readonly locations = new Map<string, Map<string, { at: string; hint: string | null }>>();

  constructor(private readonly options: AttachmentJobOptions) {}

  /** #2100: an indexing pass can retry a released job, even when the journal prefix has not changed. */
  newPass(scope: string): void {
    this.tries.delete(scope);
    this.passes.add(scope);
    if (this.held.has(scope)) this.retry.add(scope);
  }

  project(save: SealedSave, log: Stream, line: DocLine, bytes: Buffer, live?: AttachmentJob): DocLine {
    const { rel, at } = materializeAttachment(this.options.root, save, line, bytes, this.folderFor);
    const locations = this.locations.get(save.scope) ?? new Map();
    this.locations.set(save.scope, locations);
    locations.set(save.saveId, { at, hint: locationHint(at) });
    const projected = { ...line, rel };
    this.schedule(save, log, projected, at, bytes, live);
    return projected;
  }

  // Keep the writer's flush handle through a retry on Windows, as for the journal save itself.
  private folderFor = (directory: string) => {
    const existing = this.folders.get(directory);
    if (existing) return existing;
    const folder = nodeFolder(directory, undefined, 'shared');
    this.folders.set(directory, folder);
    return folder;
  };

  private schedule(
    save: SealedSave, log: Stream, line: DocLine, at: string, bytes: Buffer, live?: AttachmentJob,
  ) {
    const { recover, installId, ready } = this.options;
    if (!recover || line.pc !== installId) return;
    const effect = 'attachment-index';
    const tracked = this.held.get(save.scope) ?? new Map();
    this.held.set(save.scope, tracked);
    tracked.set(line.docId, { log, save });
    const status = log.effectStatus(save.saveId, effect);
    if (status.kind !== 'ready' || this.active.has(save.saveId)) return;
    if (!ready()) {
      this.retry.add(save.scope);
      return;
    }
    const tries = this.count(save);
    if (tries > control.limits.aiRetries) return;
    if (status.cause !== undefined && tries === 0 && !this.passes.has(save.scope)) return;
    const work = this.dispatch(save, log, effect, () =>
      live ? live(line, at) : recover(save.scope, line, at, bytes));
    this.active.set(save.saveId, { scope: save.scope, work });
  }

  private count(save: SealedSave): number {
    return this.tries.get(save.scope)?.get(save.saveId) ?? 0;
  }

  private recordTry(save: SealedSave) {
    const tries = this.tries.get(save.scope) ?? new Map<string, number>();
    tries.set(save.saveId, this.count(save) + 1);
    this.tries.set(save.scope, tries);
  }

  private async dispatch(save: SealedSave, log: Stream, effect: string, run: () => Promise<void>) {
    const { scope, saveId } = save;
    let ran = false;
    let reproject = false;
    const attempt = () => {
      ran = true;
      this.recordTry(save);
      return runAttachmentIndex(run);
    };
    try {
      if (await log.dispatchEffect(saveId, effect, attempt, this.options.ready)) return;
      const status = log.effectStatus(saveId, effect);
      const tries = this.count(save);
      if (status.kind !== 'ready') return;
      if (!ran) {
        this.retry.add(scope);
        return;
      }
      if (status.cause === undefined || tries > control.limits.aiRetries || !this.options.ready()) return;
      const wait = doubled(control.timings.aiRetryWait, Math.min(Math.max(0, tries - 1), 2));
      await waitForSavePoll(wait, this.options.stopping);
      reproject = this.options.ready();
    } catch (error) {
      this.retry.add(scope);
      noted(error, 'running the saved attachment index job');
    } finally {
      this.active.delete(saveId);
    }
    if (reproject) this.reproject(scope);
  }

  private reproject(scope: string) {
    this.retry.add(scope);
    try {
      this.options.refresh?.(scope);
    } catch (error) {
      noted(error, 'Refreshing saved attachment indexing after release');
    }
  }

  needsProjection(scope: string) {
    if (this.retry.delete(scope)) return true;
    for (const { at, hint } of this.locations.get(scope)?.values() ?? []) {
      try {
        if (locationHint(at) !== hint) return true;
      } catch (error) {
        noted(error, `Checking for a changed attachment at ${at}`);
        return true;
      }
    }
    return false;
  }

  heldIndex(scope: string, docId: string) {
    const job = this.held.get(scope)?.get(docId);
    return job !== undefined && job.log.effectStatus(job.save.saveId, 'attachment-index').kind !== 'done';
  }

  heldEffects(scope: string): EffectEvidence[] {
    return [...(this.held.get(scope)?.values() ?? [])].flatMap(({ save, log }) => {
      if (this.active.has(save.saveId)) return [];
      const effect = 'attachment-index';
      try {
        const status = log.effectStatus(save.saveId, effect);
        if (status.kind === 'done' || status.cause === undefined) return [];
        const cause = status.kind === 'ready' ? this.releasedNotice(save, status.cause) : status.cause;
        return [{ id: save.saveId, effect, cause }];
      } catch (cause) {
        noted(cause, 'Inspecting saved attachment indexing');
        return [{ id: save.saveId, effect, cause }];
      }
    });
  }

  private releasedNotice(save: SealedSave, cause: string) {
    const tries = this.count(save);
    const unit = tries === 1 ? 'try' : 'tries';
    const prefix = tries > control.limits.aiRetries ? `Held after ${tries} ${unit}: ` : '';
    return `${prefix}${cause}; it will be tried again on the next run`;
  }

  async settled(scope: string) {
    for (;;) {
      const active = [...this.active.values()].filter((job) => job.scope === scope);
      if (!active.length) return;
      await Promise.all(active.map((job) => job.work));
    }
  }

  owns(save: SealedSave) {
    return this.options.owns() && journalObservation(save).line.pc === this.options.installId;
  }
}
