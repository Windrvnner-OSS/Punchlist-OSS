/**
 * The chat agent's folder tool (agent.ts): a whole folder read for something, a batch of `width` documents at a
 * time on the fast model, a few batches at once, the most important first. The whole folder is read, never part of it
 *, and a large one only once the person has agreed.
 */
import { SOURCE_GONE, sourceKey } from './presentSources';
import { noted } from '../ports/errorNotes';
import { checkPassageCitations, completePassages } from './quoteCheck';
import { withoutAbsentMarkers } from '../domain/cite';
import { control } from '../control';
import { PARAGRAPH_SEAM, prose } from './lenient';
import { fitFolderPresentation, type FolderFinding } from './agentFolderResult';
import type { AgentRun } from './agentRun';
import { cites, dealDocKey, foundAt, withPlaces } from './agentRun';
import { asData } from './documentData';
import { batchesOf, sameDoc, splitBatch, type Batch } from './agentBatches';
import { codeOf, type Cited, type DealDoc, type Run, type Sent } from './agentKit';
import type { ResearchStep } from '../ports';
import type { Source } from '../domain/model';
import { batchAsk, noun, quoted } from './agentPrompts';
import { oneLine } from '../domain/whitespace';
import { docsUnusable, promptIdsIn } from './recordIds';
import { ATTACHED_FOLDER_ASKED, folderReadKey } from './roomPath';
import { withFewerChanges, type ChangeShare } from './limits';

/** the fields a batch's reply is read for */
const BATCH_KEYS = ['text', 'sources'];

/**
 * what a conversation has had read of a folder for something, by document, and whether the person agreed to it being
 * read whole
 */
type Place = { read: Set<string>; agreed: boolean };
/** a folder as listed for this run, by the folder's own name (or names, `; `-separated) */
type FolderList = { label: string; key: string; docs: DealDoc[] };
type BatchAnswer = { at: string; got: Sent[]; text: string; sources: Source[] };
/** the records one request sent, and the ones of them that could be opened on this PC */
type Attempt = { recs: DealDoc[]; attached: Set<string> };
/**
 * What a batch gave: one answer or failure for each part it was read in, which is the whole batch unless the service
 * refused it as too long and it was read in halves (#451).
 */
type BatchOutcome = { attempts: Attempt[]; answers: BatchAnswer[]; failures: string[] };
type BatchReading = { batch: Batch; at: string; step: ResearchStep; outcome: BatchOutcome; attempt?: Attempt };

/** keep the last `limits.folderChatsKept` of a map, the most recent last */
function keepRecent<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > control.limits.folderChatsKept) map.delete(map.keys().next().value!);
}

/** what the agent keeps of folder reads from one answer to the next, for the app's run */
export class FolderMemory {
  /**
   * What each conversation has had read of each folder, for each thing (by document), and whether the person agreed to
   * a large one being read whole: so that "read on" in the same conversation carries on, and a new conversation reads
   * afresh. The last `limits.folderChatsKept`, for the app's run.
   */
  readonly places = new Map<string, Place>();
  /**
   * the large folders each conversation has asked the person about, by folder alone, with what it was to be read for
   * and the answer that asked
   */
  readonly asks = new Map<string, { lookFor: string; run: Run }>();
}

/** the folder tool for one answer */
export class FolderReader {
  /** the folder lists made in this run, by the folder as asked for and as found, each with what it was read for */
  private readonly lists = new Map<string, FolderList>();

  constructor(
    private readonly run: AgentRun,
    private readonly memory: FolderMemory,
    private readonly limits: { width: number; folderDocs: number },
  ) {}

  /**
   * Read a whole folder for something, a batch of `width` documents at a time, the most important first; what was
   * found, for the prompt. A folder read for the same thing before in this conversation reads only what was not read
   * then (documents added since included); for something else, or in another conversation, it is read again. More
   * than `folderDocs` documents still to read are read only when the person has `agreed`. What goes back is bounded
   * (the run's `room`, #480): batches that found nothing are counted, not listed, and past the bound a batch
   * that found something gives its places only. Throws only when the service cannot be reached.
   */
  async read(said: string, lookFor: string, agreed: boolean): Promise<string> {
    const look = oneLine(lookFor).toLowerCase();
    const mark = this.run.steps.length;
    const folder = await this.list(said, lookFor);
    if (typeof folder === 'string') return folder;
    // the person agreeing to what they were asked: "all" holds for the folder they were asked about, read for what it
    // was asked for, however the model words it now
    const where = this.whereKey(folder.key);
    const ask = this.memory.asks.get(where);
    const yes = agreed && !!ask && ask.run !== this.run.progress;
    if (yes && oneLine(ask!.lookFor).toLowerCase() !== look) {
      this.run.steps.splice(mark);
      return this.read(said, ask!.lookFor, true);
    }
    // what this conversation has had read of this folder for this, by document: the list is made afresh each time, so
    // documents added since join it
    const key = `${where}|${look}`;
    const place = this.memory.places.get(key) ?? { read: new Set<string>(), agreed: false };
    keepRecent(this.memory.places, key, place);
    const total = folder.docs.length;
    const todo = folder.docs.filter((x) => !place.read.has(dealDocKey(x)));
    const toRead = todo.length;
    const readBefore = total - toRead;
    if (!toRead) {
      return `You have had all ${total} documents in ${folder.label} read for ${quoted(lookFor)} in this conversation `
        + 'already: what they say is above or in an earlier answer.';
    }
    const earlier = readBefore
      ? ` ${readBefore} of its documents were read for this earlier in this conversation; these are the other `
        + `${toRead}.`
      : '';
    // a large folder is read whole only once the person has said to: the app asks once, and takes "all" only in a later
    // answer than the one that asked; agreed, reading on does not ask again
    if (toRead > this.limits.folderDocs && !place.agreed) {
      if (!yes) {
        keepRecent(this.memory.asks, where, { lookFor, run: this.run.progress });
        return this.askFirst(folder.label, total, readBefore, toRead, earlier);
      }
      place.agreed = true;
      this.memory.asks.delete(where);
    }
    const reading = { label: folder.label, lookFor, toRead };
    const pass = new FolderPass(this.run, reading, this.batches(todo), this.limits.width);
    // when it throws, nothing of it reached an answer: nothing is kept as read
    await pass.readAll();
    // a batch that failed is not kept as read, so reading on takes it again
    for (const id of pass.readNow) place.read.add(id);
    const readCount = todo.filter((doc) => pass.readNow.has(dealDocKey(doc))).length;
    if (pass.stoppedEarly()) {
      return pass.result(`The person stopped the reading of ${folder.label} for ${quoted(lookFor)} after `
        + `${readCount} of ${toRead} documents, the most important first.${earlier} The rest were not read: if `
        + 'asked to read on, use the folder tool with the same folder and lookFor, and it reads the ones not read '
        + 'yet.');
    }
    const which = readBefore ? `the other ${toRead}` : `all ${toRead}`;
    const documents = `${which} documents in ${folder.label}`;
    const request = readCount < toRead ? `You asked to read ${documents}` : `You had ${documents} read`;
    const coverage = readCoverage(readCount, toRead);
    return pass.result(`${request} for ${quoted(lookFor)}, the most important first; ${coverage}.${earlier}`);
  }

  /**
   * The folder's documents in the order to read them, listed once a run for the folder as asked for and for what it is
   * read for; or what to tell the main session when the folder is not there or has no documents.
   */
  private async list(said: string, lookFor: string): Promise<FolderList | string> {
    const look = oneLine(lookFor).toLowerCase();
    // A path can select a narrower folder than its display name (#1678, #1694).
    const asked = `${said}|${look}`;
    const listed = this.lists.get(asked);
    if (listed) return listed;
    // the folder of an attached file is named once the deals are read, as each deal shows it, never by its marker
    const named = ATTACHED_FOLDER_ASKED.test(said) ? undefined : said;
    const listing = (folder?: string) => `Listed the documents ${folder ? `in ${quoted(folder)} ` : ''}by priority`;
    const listingAt = this.run.steps.length;
    const step = this.run.step({ kind: 'search', text: listing(named) });
    const got = await this.run.kit.folder(this.run.question.deals, said, lookFor);
    step.text = listing(got.asked ?? named);
    if (!got.docs.length) {
      Object.assign(step, { result: got.folders.length ? 'no documents' : 'no such folder', done: true });
      if (got.folders.length) {
        return this.run.refuse(`The folder ${got.folders.join('; ')} has no documents that can be read.`);
      }
      const near = got.near.length ? ` The data room's folders include: ${got.near.join('; ')}.` : '';
      return this.run.refuse(
        `No folder answers to:\n${asData(said)}\n${near} Name a folder that is there, or search instead.`);
    }
    const label = got.folders.join('; ');
    const key = folderReadKey(label, got.docs);
    const alias = `${key}|${look}`;
    const previous = this.lists.get(alias);
    const folder = previous ?? { label, key, docs: got.docs };
    this.lists.set(asked, folder);
    this.lists.set(alias, folder);
    // Keep one listing step when two names resolve to the same folder.
    if (previous) {
      this.run.steps.splice(listingAt, 1);
    } else {
      Object.assign(step, { result: `${got.docs.length} ${noun(got.docs.length, 'document')}`, done: true });
    }
    return folder;
  }

  /** the conversation (or, outside one, this run), the deals and the folder: what an ask and a place are kept by */
  private whereKey(key: string): string {
    const { question, progress } = this.run;
    const conversation = question.conversation ?? `run ${question.runId ?? progress.t0}`;
    return `${conversation}|${[...question.deals].sort().join(',')}|${key}`;
  }

  /** what the main session is told when a large folder waits for the person to agree */
  private askFirst(label: string, total: number, readBefore: number, toRead: number, earlier: string): string {
    const notYet = readBefore ? `, ${toRead} of them not read yet` : '';
    const which = readBefore ? `the other ${toRead}` : `all ${toRead} of them`;
    return `${label} has ${total} documents${notYet}, more than the ${this.limits.folderDocs} that are read without `
      + `asking.${earlier} Nothing more has been read. Answer now, with no tool, by asking the person whether to read `
      + `${which}, saying how many there are. If they agree, use the folder tool with the same folder and lookFor and `
      + '"all": true.';
  }

  /** the batches: `width` documents each, a blackline with its clean draft (`batchesOf`) */
  private batches(todo: DealDoc[]): Batch[] {
    return batchesOf(todo, this.run.kit.cleanDrafts, this.limits.width);
  }
}

/** one folder read: its batches, read a few at a time, and what they found */
class FolderPass {
  /** what was opened before this read: still listed, whatever it finds */
  private readonly before: Set<Sent>;
  /** what this read may hand the main session: the room the prompt had left before this read opened anything */
  private readonly room: number;
  /** what this read was given and could read: kept for the conversation only if the read ends without failing */
  readonly readNow = new Set<string>();
  /** one outcome per started batch, applied to the conversation in order after the workers finish */
  private readonly outcomes: BatchOutcome[] = [];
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
    if (this.broke) throw this.broke;
    for (const { answers } of this.outcomes) {
      for (const answer of answers) this.recordRead(answer);
    }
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
      if (!read.reply) return this.notRead(reading, read.why, 'could not be read');
      await this.accept(reading, read.got, read.reply);
    } catch (e) {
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
    const { kit } = this.run;
    delete reading.attempt;
    const { files, preparation, listing, got, listedHandles = [] } = await kit.send(
      reading.batch.recs, this.run.spansDeals, share, (doc) => this.run.retryPath(doc), this.fast,
    );
    const attached = new Set(got.map(dealDocKey));
    reading.attempt = { recs: reading.batch.recs, attached };
    if (!got.length) {
      return null;
    }
    const { label, lookFor, toRead } = this.folder;
    const { first, last } = reading.batch;
    const body = batchAsk({ first, last, count: toRead, label }, lookFor, this.run.question.message);
    const prompt = `Documents:\n${listing}\n\n${body}`;
    // a reply naming an id, or citing a document, the batch was not given is asked again (#1162, #1665): a batch is
    // given its documents and what its prompt says, which carries what the main model looked for
    const shown = promptIdsIn(body);
    const listed = [...this.run.handlesInListing(listing), ...listedHandles];
    const unusable = docsUnusable(got, this.run.spansDeals, BATCH_KEYS, kit.where, shown, [], listed);
    const why: { error?: Error } = {};
    const ask = { kind: 'folder', model: this.fast, system: kit.rules, files, preparation, prompt, unusable, why };
    const fitted = (reply: Record<string, unknown>) =>
      kit.fit(prose(reply.text).join(PARAGRAPH_SEAM), reply.sources as Cited[], got, true);
    const citations = async (reply: Record<string, unknown>) => checkPassageCitations(reply, await fitted(reply));
    const complete = completePassages(fitted);
    const present = ({ dealId, rec }: Sent) => !preparation?.missing.has(sourceKey(dealId, rec.docId));
    try {
      const reply = await kit.askJson(ask, BATCH_KEYS, '{"text": "…", "sources": […]}', citations, complete);
      const reason = why.error && codeOf(why.error) === SOURCE_GONE
        ? why.error.message : 'the reply on them could not be read';
      return { got: got.filter(present), reply, why: reason };
    } finally {
      // 4b/4c: dispatch can drop a source before either a reply or a provider refusal.
      for (const doc of got) if (!present(doc)) attached.delete(dealDocKey(doc));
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
    const fitted = await kit.fit(prose(reply.text).join(' '), reply.sources as Cited[], got, true);
    const { sources } = fitted;
    const text = withoutAbsentMarkers(fitted.text);
    reading.outcome.answers.push({ at: reading.at, got, text, sources });
    if (sources.length) reading.step.found = sources.map(foundAt);
    const result = sources.length ? `${sources.length} ${noun(sources.length, 'passage')}` : text;
    finish(reading.step, result || 'nothing on this');
  }

  /** After the batch workers finish, put successful reads into the conversation in folder order. */
  private recordRead({ at, got, text, sources }: BatchAnswer): void {
    const cited: Sent[] = [];
    for (const doc of got) {
      this.readNow.add(dealDocKey(doc));
      const previous = this.run.opened.find((sent) => sameDoc(sent, doc));
      const wasListed = previous && !this.run.quiet.has(previous);
      const sent = this.run.open(doc.dealId, doc.rec);
      if (sources.some((source) => cites(source, sent))) cited.push(sent);
      else if (!wasListed) this.run.quiet.add(sent);
    }
    if (!sources.length) {
      if (text) this.findings.push({ full: `${at}: ${text}`, short: `${at}: ${text}`, cited });
      return;
    }
    const ids = this.run.idsOf(sources);
    const handles = cited.map((doc) => this.run.idOf(doc)).join(', ');
    const places = [...new Set(sources.map((source, index) => `${ids[index]} ${source.loc}`))];
    const excerpt = withPlaces(text, ids, sources);
    const unmarked = places.filter((place) => !excerpt.includes(`[${place}]`));
    const otherPlaces = unmarked.length ? `\nPassages at ${unmarked.join(', ')}.` : '';
    this.findings.push({
      full: `${at}: ${handles}.\n${asData(excerpt)}${otherPlaces}`,
      short: `${at}: passages at ${places.join(', ')}.`,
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
      ? `\n${missing.size} unavailable ${noun(missing.size, 'file')}. If asked to retry, read the folder again.` : '';
    const unread = failed + unavailable;
    const hasFindings = this.findings.length > 0;
    const quietBatches = this.outcomes.filter((outcome) => quietOutcome(outcome)).length;
    const quiet = quietBatches
      ? `\n${quietBatches} ${noun(quietBatches, 'batch', 'batches')} said nothing about it; their documents `
        + 'are not listed, but can be read by path.'
      : '';
    const said = heading + (hasFindings ? '\nWhat they say:'
      : unread ? '\nNone of the files read says anything about it.' : '\nNone of them says anything about it.');
    const notes = (hasFindings ? quiet : '') + unread;
    const room = this.room - said.length - notes.length;
    const findings = this.findings;
    const paths = [...missing.values()].map((doc) => this.run.retryPath(doc));
    const listing = { before: this.before, line: (doc: Sent) => this.run.docLine(doc, true) };
    const { names, families, found } = fitFolderPresentation(
      findings, paths, listing, room, (docs, spare) => this.run.familyBlocks(docs, spare),
    );
    this.run.noteExcerptHandles(found.lines.join('\n'));
    for (const doc of found.over.flat()) if (!found.shown.has(doc)) this.run.quiet.add(doc);
    const reasons = failures.length ? `\nNot read: ${failures.join('; ')}.` : '';
    const details = reasons.length <= room - names.length - families.length - found.used ? reasons : '';
    const passages = found.lines.map((x) => `\n${x}`).join('');
    return `${said}${passages}${notes}${names}${details}${families}`;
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

/** why a part is not read: the service's refusal or cut-off, or the read itself failing */
function whyNotRead(code: string | undefined, records: number): string {
  if (code === 'toolong') return records > 1 ? 'they were too long to send together' : 'it was too long to send';
  return code === 'cutoff' ? 'the reply on them was cut off' : 'they could not be read';
}

/** whether a batch was read and returned no text or sources */
function quietOutcome({ answers }: BatchOutcome): boolean {
  return answers.length > 0 && answers.every((answer) => !answer.text && !answer.sources.length);
}

/** a batch's places in the folder, as its step and its failures name them */
function placesOf(batch: Batch): string {
  return batch.first === batch.last ? `Document ${batch.first}` : `Documents ${batch.first}–${batch.last}`;
}

function readCoverage(read: number, requested: number): string {
  if (read < requested) return `${read} of ${requested} were read`;
  if (read === 1) return '1 was read';
  return `${read} were read`;
}

/** a step done, with its result */
function finish(step: ResearchStep, result: string): void {
  Object.assign(step, { result, done: true });
}
