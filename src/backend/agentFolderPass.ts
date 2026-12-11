import { readUnits, renderUnits, UNIT_SHAPE } from './citationUnits';
import { noted } from '../ports/errorNotes';
import { STOPPED_TOOL, stoppedBy } from './agentStop';
import { checkPassageCitations, completePassages } from './quoteCheck';
import { markerPieces } from '../domain/cite';
import { control } from '../control';
import { PARAGRAPH_SEAM } from './lenient';
import { fitCountedEntries } from './countedPresentation';
import { fitFolderPresentation, type FolderFinding } from './agentFolderResult';
import { cites, dealDocKey, foundAt, withEarlierCoverage, withPlaces, type AgentRun } from './agentRun';
import { continuation } from './agentWorkbookRead';
import { asData } from './documentData';
import { sameDoc, splitBatch, type Batch } from './agentBatches';
import { codeOf, type Cited, type DealDoc, type Sent } from './agentKit';
import type { ResearchStep } from '../ports';
import type { Source } from '../domain/model';
import { batchAsk, noun, quoted } from './agentPrompts';
import { docsUnusable, promptIdsIn } from './recordIds';
import { withFewerChanges, type ChangeShare } from './limits';
import { createWorkbookProjection, hasUnshownWorkbookRows } from './workbookReads';
import { preparedHandles, preparedPresent, SOURCE_GONE, sourceKey } from './presentSources';

/** The fields a batch's reply is read for. */
const BATCH_KEYS = ['text', 'sources'];

type BatchAnswer = { at: string; got: Sent[]; text: string; sources: Source[] };
/** the records one request sent, and the ones of them that could be opened on this PC */
type Attempt = { recs: DealDoc[]; attached: Set<string> };
/**
 * What a batch gave: one answer or failure for each part it was read in, which is the whole batch unless the service
 * refused it as too long and it was read in halves (#451).
 */
type BatchOutcome = { attempts: Attempt[]; answers: BatchAnswer[]; failures: string[] };
type BatchReading = { batch: Batch; at: string; step: ResearchStep; outcome: BatchOutcome; attempt?: Attempt };

/** one folder read: its batches, read a few at a time, and what they found */
export class FolderPass {
  /** what was opened before this read: still listed, whatever it finds */
  private readonly before: Set<Sent>;
  /** what this read may hand the main session: the room the prompt had left before this read opened anything */
  private readonly room: number;
  /** what this read was given and could read: kept for the conversation only if the read ends without failing */
  readonly readNow = new Set<string>();
  /** one outcome per started batch, applied to the conversation in order after the workers finish */
  private readonly outcomes: BatchOutcome[] = [];
  private readonly omissions = new Map<string, string>();
  /** what each part found, in the batches' order */
  private readonly findings: FolderFinding[] = [];
  /** the batches that found nothing */
  /** the next batch to start */
  private nextBatch = 0;
  /** what the first batch to fail for good threw: no more is sent once it is set */
  private broke: unknown = null;
  /** whether a part of a batch was not begun because the person stopped the read (#451) */
  private partsStopped = false;
  private fast = '';

  /** `toRead`: how many of the folder's documents this read is of, not counting the clean drafts paired with them */
  constructor(
    private readonly run: AgentRun,
    private readonly folder: { label: string; lookFor: string; toRead: number },
    private readonly batches: Batch[],
    /** the most records a request sends: lowered for the batches not begun once the service refuses one as too long */
    private width: number,
  ) {
    this.before = new Set(run.shown());
    this.room = run.room();
  }

  /** whether the person stopped the read before every batch, or every half of one, was started */
  stoppedEarly(): boolean {
    return this.nextBatch < this.batches.length || this.partsStopped;
  }

  /**
   * A few batches at a time, in order; a service that cannot be reached, or the person stopping it, starts no more.
   * Throws what the first batch to fail for good threw.
   */
  async readAll(): Promise<void> {
    this.fast = (await this.run.kit.models()).fast;
    const worker = async () => {
      while (!this.broke && !this.run.progress.stopped && this.nextBatch < this.batches.length) {
        const index = this.nextBatch++;
        try {
          await this.readBatch(index);
        } catch (e) {
          this.broke ??= e;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(control.limits.folderAtOnce, this.batches.length) }, worker));
    for (const { answers } of this.outcomes) {
      for (const answer of answers) this.recordRead(answer);
    }
    if (this.broke) throw this.broke;
  }

  /**
   * One batch, read on the fast model, in parts no larger than the size the service has taken in this read; what it
   * found is kept in its outcome. Its two calls are awaited here and nowhere deeper, so that batches read side by side
   * interleave as they always have.
   */
  private async readBatch(index: number): Promise<void> {
    const outcome: BatchOutcome = { attempts: [], answers: [], failures: [] };
    this.outcomes[index] = outcome;
    await this.readParts(this.fit(this.batches[index]), outcome, false);
  }

  /** the parts of a batch no larger than `width`, cut as a refused batch is (`splitBatch`) */
  private fit(batch: Batch): Batch[] {
    const halves = batch.recs.length > this.width ? splitBatch(batch) : [];
    return halves.length ? halves.flatMap((half) => this.fit(half)) : [batch];
  }

  /**
   * The parts of a batch one after the other. `checkStop`: whether the person may have stopped the read since the
   * batch began; a part not begun then is listed as not read (#451).
   */
  private async readParts(parts: Batch[], outcome: BatchOutcome, checkStop: boolean): Promise<void> {
    for (const [at, part] of parts.entries()) {
      if (this.broke) return;
      if (this.run.progress.stopped && (checkStop || at > 0)) {
        outcome.failures.push(`${placesOf(part).toLowerCase()} (the reading was stopped)`);
        this.partsStopped = true;
        continue;
      }
      await this.readPart(part, outcome);
    }
  }

  /**
   * One part of a batch. A part the service refuses as too long, after listing fewer tracked changes while it lists
   * any (#1381), is read in halves, down to one document, and the smaller size is kept for the parts not yet begun
   * (#451); one document refused alone is the only one not read.
   */
  private async readPart(batch: Batch, outcome: BatchOutcome): Promise<void> {
    const reading = this.startPart(batch, outcome);
    try {
      const read = await withFewerChanges((share) => this.askBatch(reading, share));
      this.keepAttempt(reading);
      if (!read) return finish(reading.step, 'could not be opened');
      if (!read.reply) {
        return this.notRead(reading, read.why ?? 'the reply on them could not be read', 'could not be read');
      }
      await this.accept(reading, read.got, read.reply);
    } catch (e) {
      if (stoppedBy(this.run, e)) {
        this.partsStopped = true;
        noted(e, 'stopping a folder read');
        this.notRead(reading, STOPPED_TOOL, STOPPED_TOOL);
        return;
      }
      const code = codeOf(e);
      const halves = code === 'toolong' ? splitBatch(batch) : [];
      // the halves send these files again: what this request attached must not stand for them
      if (halves.length) delete reading.attempt;
      this.keepAttempt(reading);
      if (code === 'unreachable') throw e;
      if (halves.length) await this.readInHalves(reading, halves);
      else {
        noted(e, 'reading a folder batch');
        this.notRead(reading, whyNotRead(code, batch.recs.length), 'could not be read');
      }
    }
  }

  /** a refused part read again as its halves, which are asked at the smaller size from here on (#451) */
  private async readInHalves(reading: BatchReading, halves: Batch[]): Promise<void> {
    this.width = Math.min(this.width, Math.ceil(reading.batch.recs.length / 2));
    finish(reading.step, 'read in halves');
    await this.readParts(halves, reading.outcome, true);
  }

  /** the request that was sent, if one was, counted for the files it could not open */
  private keepAttempt(reading: BatchReading): void {
    if (reading.attempt) reading.outcome.attempts.push(reading.attempt);
    delete reading.attempt;
  }

  /** a part's documents sent and the fast model's reply on them; null when none of them could be opened on this PC */
  private async askBatch(reading: BatchReading, share: ChangeShare) {
    const { kit, question } = this.run;
    const { label, lookFor, toRead } = this.folder;
    // The workbook projection query combines the look-for words and the question.
    const projectWorkbook = createWorkbookProjection(kit)(`${lookFor} ${question.message}`);
    delete reading.attempt;
    const { files, preparation, listing, got, listedHandles = [], comparisonNotices } = await kit.send(
      reading.batch.recs, this.run.spansDeals, share, (doc) => this.run.retryPath(doc),
      this.fast, true, projectWorkbook,
    );
    if (comparisonNotices?.length) reading.outcome.failures.push(...comparisonNotices);
    const present = ({ dealId, rec }: Sent) => preparedPresent(preparation, dealId, rec.docId);
    const available = got.filter(present);
    const attached = new Set(available.map(dealDocKey));
    reading.attempt = { recs: reading.batch.recs, attached };
    if (!available.length) {
      return null;
    }
    const { first, last } = reading.batch;
    const body = batchAsk({ first, last, count: toRead, label }, lookFor, question.message);
    const prompt = `Documents:\n${listing}\n\n${body}`;
    // a reply naming an id, or citing a document, the batch was not given is asked again (#1162, #1665): a batch is
    // given its documents and what its prompt says, which carries what the main model looked for
    const shown = promptIdsIn(body);
    const listed = [...this.run.handlesInListing(listing), ...listedHandles];
    const unusable = (text: string) => {
      const handles = preparedHandles(listed, preparation, (doc) => this.run.idOf(doc));
      const opened = available.filter(present);
      const check = docsUnusable(opened, this.run.spansDeals, BATCH_KEYS, kit.where, shown, [], handles);
      return check(text);
    };
    const why: { error?: Error } = {};
    const ask = { kind: 'folder', model: this.fast, system: kit.rules, files, preparation, prompt, unusable, why };
    const fitted = (reply: Record<string, unknown>) => {
      const text = renderUnits(readUnits(reply.text).units, PARAGRAPH_SEAM);
      return kit.fit(text, reply.sources as Cited[], available, { withDeal: true });
    };
    const citations = async (reply: Record<string, unknown>) => checkPassageCitations(reply, await fitted(reply));
    const complete = completePassages(fitted);
    try {
      const shape = `{"text": ${UNIT_SHAPE}, "sources": […]}`;
      const reply = await kit.askJson(ask, BATCH_KEYS, shape, citations, complete);
      const stillPresent = got.filter(present);
      const reason = why.error && codeOf(why.error) === SOURCE_GONE
        // biome-ignore lint/plugin: render-error allowance, area PR 17
        ? why.error.message : undefined;
      return { got: stillPresent, reply, why: reason };
    } finally {
      for (const doc of got) {
        const reason = preparation?.missing.get(sourceKey(doc.dealId, doc.rec.docId));
        if (reason) this.omissions.set(dealDocKey(doc), reason);
        if (!present(doc)) attached.delete(dealDocKey(doc));
      }
    }
  }

  private startPart(batch: Batch, outcome: BatchOutcome): BatchReading {
    const at = placesOf(batch);
    const text = `Reviewed ${at.toLowerCase()} of ${this.folder.toRead} in ${quoted(this.folder.label)}`;
    const step = this.run.step({ kind: 'read', text });
    return { batch, at, step, outcome };
  }

  /** Complete the live research step, and keep its verified reply for the folder read to apply. */
  private async accept(reading: BatchReading, got: Sent[], reply: Record<string, unknown>): Promise<void> {
    const { kit } = this.run;
    const fitted = await kit.fit(
      renderUnits(readUnits(reply.text).units, ' '), reply.sources as Cited[], got,
      { withDeal: true, keepInvalid: true },
    );
    const { sources } = fitted;
    const text = markerPieces(fitted.text, fitted.sources.length).map((piece) => piece.text).join('');
    reading.outcome.answers.push({ at: reading.at, got, text, sources });
    if (sources.length) reading.step.found = sources.map(foundAt);
    const result = sources.length ? `${sources.length} ${noun(sources.length, 'passage')}` : text;
    finish(reading.step, result || 'nothing on this');
  }

  /** After the batch workers finish, put successful reads into the conversation in folder order. */
  private recordRead({ at, got, text, sources }: BatchAnswer): void {
    const cited: Sent[] = [];
    const remainders: string[] = [];
    for (const doc of got) {
      this.readNow.add(dealDocKey(doc));
      const named = sources.some((source) => cites(source, doc));
      const alreadyOpened = this.run.opened.some((sent) => sameDoc(sent, doc));
      const sent = this.run.open(doc.dealId, doc.rec, named);
      // A restored whole read has no workbook page (#2248).
      if (!alreadyOpened || sent.workbook) sent.workbook = withEarlierCoverage(sent.workbook, doc.workbook);
      if (doc.workbook) remainders.push(continuation(this.run, doc, doc.workbook, ' '));
      if (named) cited.push(sent);
    }
    const unshown = remainders.join('');
    if (!sources.length) {
      const finding = text ? `${at}: ${text}${unshown}` : unshown.trimStart();
      if (finding) this.findings.push({ full: finding, short: finding, cited });
      return;
    }
    const ids = this.run.idsOf(sources);
    const handles = cited.map((doc) => this.run.idOf(doc)).join(', ');
    const places = [...new Set(sources.map((source, index) => `${ids[index]} ${source.loc}`))];
    const excerpt = withPlaces(text, ids, sources);
    const unmarked = places.filter((place) => !excerpt.includes(`[${place}]`));
    const otherPlaces = unmarked.length ? `\nPassages at ${unmarked.join(', ')}.` : '';
    this.findings.push({
      full: `${at}: ${handles}.\n${asData(excerpt)}${otherPlaces}${unshown}`,
      short: `${at}: passages at ${places.join(', ')}.${unshown}`,
      cited,
    });
  }

  /** a batch that could not be read: tell the main session why */
  private notRead(reading: BatchReading, why: string, result: string): void {
    reading.outcome.failures.push(`${reading.at.toLowerCase()} (${why})`);
    finish(reading.step, result);
  }

  /**
   * The read's result: its heading, what the batches found, what found nothing and what could not be read. The whole
   * of it, with the documents it lists, is within the room this read began with (#480), unless the heading and the
   * counts alone are past it: then every batch that found something is counted, and nothing more is given.
   */
  result(heading: string): string {
    const missing = this.unavailableFiles();
    const failures = this.outcomes.flatMap(({ failures }) => failures);
    const failedBatches = this.outcomes.filter((outcome) => outcome.failures.length).length;
    const failed = failedBatches
      ? `\n${failedBatches} ${noun(failedBatches, 'batch', 'batches')} could not be read.` : '';
    const unavailable = missing.size
      ? `\n${missing.size} unavailable ${noun(missing.size, 'file')}. Retry by folder.` : '';
    const unread = failed + unavailable;
    const hasFindings = this.findings.length > 0;
    const quietBatches = this.outcomes.filter((outcome) => quietOutcome(outcome)).length;
    const quiet = quietBatches
      ? `\n${quietBatches} ${noun(quietBatches, 'batch', 'batches')} said nothing about it; their documents `
        + 'are not listed, but can be read by path.'
      : '';
    const said = heading + (hasFindings ? '\nWhat they say:'
      : unread ? '\nNone of the files read says anything about it.' : '\nNone of them says anything about it.');
    const notes = (hasFindings ? quiet : '') + unread + (this.stoppedEarly() ? `\n${STOPPED_TOOL}.` : '');
    const room = this.room - said.length - notes.length;
    const findings = this.findings;
    const paths = [...missing.values()].map((doc) => this.run.retryPath(doc));
    const listing = { before: this.before, line: (doc: Sent) => this.run.docLine(doc, true) };
    const reasons = this.notReadReasons(missing, failures);
    const reserve = reasonsFloor(reasons);
    const { names, families, found } = fitFolderPresentation(
      findings, paths, listing, room - reserve, (docs, spare) => this.run.fitFamilyBlocks(docs, spare),
    );
    this.run.noteExcerptHandles(found.lines.join('\n'));
    for (const doc of found.over.flat()) if (!found.shown.has(doc)) this.run.quiet.add(doc);
    const details = fitReasons(reasons, room - names.length - families.length - found.used);
    const passages = found.lines.map((x) => `\n${x}`).join('');
    return `${said}${passages}${notes}${names}${details}${families}`;
  }

  private notReadReasons(missing: ReadonlyMap<string, DealDoc>, failures: string[]): string[] {
    const omitted = [...missing.keys()].flatMap((key) => {
      const reason = this.omissions.get(key);
      return reason && !failures.some((failure) => failure.includes(reason)) ? [reason] : [];
    });
    return [...failures, ...omitted];
  }

  /** Only batches that resolved their attachments know which files were unavailable. */
  private unavailableFiles(): Map<string, DealDoc> {
    const attempts = this.outcomes.flatMap((outcome) => outcome.attempts);
    const available = new Set(attempts.flatMap(({ attached }) => [...attached]));
    const attempted = attempts.flatMap(({ recs }) => recs);
    const unavailable = attempted.filter((doc) => !available.has(dealDocKey(doc)));
    return new Map(unavailable.map((doc) => [dealDocKey(doc), doc]));
  }

}

const reasonsHeading = '\nNot read: ';
const reasonsNotice = (count: number) => `\n${count} more ${noun(count, 'reason')} not shown.`;
const fullReasons = (reasons: string[]) => reasons.length ? `${reasonsHeading}${reasons.join('; ')}.` : '';

function reasonsFloor(reasons: string[]): number {
  return reasons.length ? Math.min(fullReasons(reasons).length, reasonsNotice(reasons.length).length) : 0;
}

function fitReasons(reasons: string[], room: number): string {
  const full = fullReasons(reasons);
  if (full.length <= room) return full;
  const { shown, omitted } = fitCountedEntries(reasons, room - reasonsHeading.length + 1,
    (reason) => reason.length + 2, reasonsNotice);
  return fullReasons(shown) + omitted;
}

/** why a part is not read: the service's refusal or cut-off, or the read itself failing */
function whyNotRead(code: string | undefined, records: number): string {
  if (code === 'toolong') return records > 1 ? 'they were too long to send together' : 'it was too long to send';
  return code === 'cutoff' ? 'the reply on them was cut off' : 'they could not be read';
}

/** whether a batch was read and returned no text or sources */
function quietOutcome({ answers }: BatchOutcome): boolean {
  return answers.length > 0 && answers.every(({ text, sources, got }) =>
    !text && !sources.length && !got.some(hasUnshownWorkbookRows));
}

/** a batch's places in the folder, as its step and its failures name them */
function placesOf(batch: Batch): string {
  return batch.first === batch.last ? `Document ${batch.first}` : `Documents ${batch.first}–${batch.last}`;
}

export function readCoverage(read: number, requested: number): string {
  if (read < requested) return `${read} of ${requested} were read`;
  if (read === 1) return '1 was read';
  return `${read} were read`;
}

/** a step done, with its result */
function finish(step: ResearchStep, result: string): void {
  Object.assign(step, { result, done: true });
}
