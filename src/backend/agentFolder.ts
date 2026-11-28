/**
 * The chat agent's folder tool (agent.ts): a whole folder read for something, a batch of `width` documents at a
 * time on the fast model, a few batches at once, the most important first. The whole folder is read, never part of it
 *, and a large one only once the person has agreed.
 */
import { prose } from './lenient';
import { folderKey } from './folderList';
import type { AgentRun } from './agentRun';
import { cites, dealDocKey, foundAt, withPlaces } from './agentRun';
import { batchesOf, sameDoc, type Batch } from './agentBatches';
import { codeOf, type Cited, type DealDoc, type Run, type Sent } from './agentKit';
import type { ResearchStep } from '../ports';
import type { Source } from '../domain/model';
import { batchAsk, noun, oneLine, quoted } from './agentPrompts';
import { docsUnusable } from './recordIds';
import { withFewerChanges, type ChangeShare } from './limits';

/** batches of a folder review read at the same time */
const AT_ONCE = 3;
/** the fields a batch's reply is read for */
const BATCH_KEYS = ['text', 'sources'];
/** room for the listing's heading and its separation from the other prompt blocks */
const LISTING_HEADING_CHARS = '\n\nDocuments opened so far (cite them by id):\n'.length;
/** how many conversations the agent keeps folder reads and asks for */
const KEPT = 30;

/**
 * what a conversation has had read of a folder for something, by document, and whether the person agreed to it being
 * read whole
 */
type Place = { read: Set<string>; agreed: boolean };
/** a folder as listed for this run, by the folder's own name (or names, `; `-separated) */
type FolderList = { label: string; docs: DealDoc[] };
/** what a batch found, for the main session */
type BatchFinding = { at: string; ids: string; text: string; places: string; cited: Sent[] };
type FittedFindings = { lines: string[]; over: Sent[][]; shown: Set<Sent>; used: number };
type BatchAnswer = { at: string; got: Sent[]; text: string; sources: Source[] };
/** A batch resolves its own final attachment attempt and the reply on it. */
type BatchOutcome = { attached?: Set<string>; answer?: BatchAnswer; failure?: string };
type BatchReading = { batch: Batch; at: string; step: ResearchStep; outcome: BatchOutcome };

/** keep the last few of a map, the most recent last */
function keepRecent<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > KEPT) map.delete(map.keys().next().value!);
}

/** what the agent keeps of folder reads from one answer to the next, for the app's run */
export class FolderMemory {
  /**
   * What each conversation has had read of each folder, for each thing (by document), and whether the person agreed to
   * a large one being read whole: so that "read on" in the same conversation carries on, and a new conversation reads
   * afresh. The last 30, for the app's run.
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
    const where = this.whereKey(folder.label);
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
    const pass = new FolderPass(this.run, { label: folder.label, lookFor, toRead }, this.batches(todo));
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
    const asked = `${folderKey(said) || oneLine(said).toLowerCase()}|${look}`;
    const listed = this.lists.get(asked);
    if (listed) return listed;
    const step = this.run.step({ kind: 'search', text: `Listed the documents in ${quoted(said)} by priority` });
    const got = await this.run.kit.folder(this.run.question.deals, said, lookFor);
    if (!got.docs.length) {
      Object.assign(step, { result: got.folders.length ? 'no documents' : 'no such folder', done: true });
      if (got.folders.length) return `The folder ${got.folders.join('; ')} has no documents that can be read.`;
      const near = got.near.length ? ` The data room's folders include: ${got.near.join('; ')}.` : '';
      return `No folder answers to ${quoted(said)}.${near} Name a folder that is there, or search instead.`;
    }
    const label = got.folders.join('; ');
    // the same folder by another name is the same list
    const folder = this.lists.get(`${label}|${look}`) ?? { label, docs: got.docs };
    this.lists.set(asked, folder);
    this.lists.set(`${label}|${look}`, folder);
    Object.assign(step, { result: `${got.docs.length} ${noun(got.docs.length, 'document')}`, done: true });
    return folder;
  }

  /** the conversation (or, outside one, this run), the deals and the folder: what an ask and a place are kept by */
  private whereKey(label: string): string {
    const { question, progress } = this.run;
    const conversation = question.conversation ?? `run ${question.runId ?? progress.t0}`;
    return `${conversation}|${[...question.deals].sort().join(',')}|${label}`;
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
  /** what each batch found, in the batches' order, whichever finishes first */
  private readonly findings: (BatchFinding | undefined)[] = [];
  /** the batches that found nothing */
  private quietBatches = 0;
  /** the next batch to start */
  private nextBatch = 0;
  private fast = '';

  /** `toRead`: how many of the folder's documents this read is of, not counting the clean drafts paired with them */
  constructor(
    private readonly run: AgentRun,
    private readonly folder: { label: string; lookFor: string; toRead: number },
    private readonly batches: Batch[],
  ) {
    this.before = new Set(run.shown());
    this.room = run.room();
  }

  /** whether the person stopped the read before every batch was started */
  stoppedEarly(): boolean {
    return this.nextBatch < this.batches.length;
  }

  /**
   * A few batches at a time, in order; a service that cannot be reached, or the person stopping it, starts no more.
   * Throws what the first batch to fail for good threw.
   */
  async readAll(): Promise<void> {
    this.fast = (await this.run.kit.models()).fast;
    let broke: unknown = null;
    const worker = async () => {
      while (!broke && !this.run.progress.stopped && this.nextBatch < this.batches.length) {
        const index = this.nextBatch++;
        try {
          await this.readBatch(index);
        } catch (e) {
          broke ??= e;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, this.batches.length) }, worker));
    if (broke) throw broke;
    for (const [index, { answer }] of this.outcomes.entries()) {
      if (answer) this.recordRead(index, answer);
    }
  }

  /**
   * One batch, read on the fast model; what it found is kept in `findings`, in the batch's place. Its two calls are
   * awaited here and nowhere deeper, so that batches read side by side interleave as they always have.
   */
  private async readBatch(index: number): Promise<void> {
    const reading = this.startBatch(index);
    try {
      // a batch refused as too long lists fewer tracked changes, while it lists any, before it is not read (#1381)
      const read = await withFewerChanges((share) => this.askBatch(reading, share));
      if (!read) return finish(reading.step, 'could not be opened');
      if (!read.reply) return this.notRead(reading, 'the reply on them could not be read', 'could not be read');
      this.accept(reading, read.got, read.reply);
    } catch (e) {
      const code = codeOf(e);
      if (code === 'unreachable') throw e;
      const why = code === 'toolong' ? 'they were too long to send together'
        : code === 'cutoff' ? 'the reply on them was cut off'
        : 'they could not be read';
      this.notRead(reading, why, 'could not be read');
    }
  }

  /** a batch's documents sent and the fast model's reply on them; null when none of them could be opened on this PC */
  private async askBatch(reading: BatchReading, share: ChangeShare) {
    const { kit } = this.run;
    delete reading.outcome.attached;
    const { files, listing, got } = await kit.send(reading.batch.recs, this.run.spansDeals, share);
    reading.outcome.attached = new Set(got.map(dealDocKey));
    if (!got.length) {
      return null;
    }
    const prompt = this.ask(reading, listing);
    // a reply citing a document the batch was not given is asked again (#1162)
    const unusable = docsUnusable(got, this.run.spansDeals, BATCH_KEYS, kit.where);
    const ask = { kind: 'folder', model: this.fast, system: kit.rules, files, prompt, unusable };
    return { got, reply: await kit.askJson(ask, BATCH_KEYS, '{"text": "…", "sources": […]}') };
  }

  private startBatch(index: number): BatchReading {
    const batch = this.batches[index];
    const at = batch.first === batch.last ? `Document ${batch.first}` : `Documents ${batch.first}–${batch.last}`;
    const text = `Reviewed ${at.toLowerCase()} of ${this.folder.toRead} in ${quoted(this.folder.label)}`;
    const step = this.run.step({ kind: 'read', text });
    const outcome: BatchOutcome = {};
    this.outcomes[index] = outcome;
    return { batch, at, step, outcome };
  }

  /** what a batch asks of the fast model */
  private ask(reading: BatchReading, listing: string): string {
    const { label, lookFor, toRead } = this.folder;
    const { first, last } = reading.batch;
    return batchAsk({ listing, first, last, count: toRead, label }, lookFor, this.run.question.message);
  }

  /** Complete the live research step, and keep its verified reply for the folder read to apply. */
  private accept(reading: BatchReading, got: Sent[], reply: Record<string, unknown>): void {
    const { kit } = this.run;
    const { text, sources } = kit.fit(prose(reply.text).join(' '), reply.sources as Cited[], got, true);
    reading.outcome.answer = { at: reading.at, got, text, sources };
    if (sources.length) reading.step.found = sources.map(foundAt);
    finish(reading.step, sources.length ? `${sources.length} ${noun(sources.length, 'passage')}` : 'nothing on this');
  }

  /** After the batch workers finish, put successful reads into the conversation in folder order. */
  private recordRead(index: number, { at, got, text, sources }: BatchAnswer): void {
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
      this.quietBatches++;
      return;
    }
    const ids = this.run.idsOf(sources);
    this.findings[index] = {
      at,
      ids: cited.map((doc) => this.run.idOf(doc)).join(', '),
      text: withPlaces(text, ids, sources),
      places: [...new Set(sources.map((x, i) => `${ids[i]} ${x.loc}`))].join(', '),
      cited,
    };
  }

  /** a batch that could not be read: tell the main session why */
  private notRead(reading: BatchReading, why: string, result: string): void {
    reading.outcome.failure = `${reading.at.toLowerCase()} (${why})`;
    finish(reading.step, result);
  }

  /**
   * The read's result: its heading, what the batches found, what found nothing and what could not be read. The whole
   * of it, with the documents it lists, is within the room this read began with (#480), unless the heading and the
   * counts alone are past it: then every batch that found something is counted, and nothing more is given.
   */
  result(heading: string): string {
    const missing = this.unavailableFiles();
    const failures = this.outcomes.flatMap(({ failure }) => failure ? [failure] : []);
    const failed = failures.length
      ? `\n${failures.length} ${noun(failures.length, 'batch', 'batches')} could not be read.` : '';
    const unavailable = missing.size
      ? `\n${missing.size} unavailable ${noun(missing.size, 'file')}. If asked to retry, read the folder again.` : '';
    const unread = failed + unavailable;
    const hasFindings = this.findings.some(Boolean);
    const quiet = this.quietBatches
      ? `\n${this.quietBatches} ${noun(this.quietBatches, 'batch', 'batches')} said nothing about it; their documents `
        + 'are not listed, but can be read by path.'
      : '';
    const said = heading + (hasFindings ? '\nWhat they say:'
      : unread ? '\nNone of the files read says anything about it.' : '\nNone of them says anything about it.');
    const notes = (hasFindings ? quiet : '') + unread;
    const room = this.room - said.length - notes.length;
    const { names, found } = this.fitResult(room, missing, hasFindings);
    for (const doc of found.over.flat()) if (!found.shown.has(doc)) this.run.quiet.add(doc);
    const reasons = failures.length ? `\nNot read: ${failures.join('; ')}.` : '';
    const details = reasons.length <= room - names.length - found.used ? reasons : '';
    return `${said}${found.lines.map((x) => `\n${x}`).join('')}${notes}${names}${details}`;
  }

  /** Give all names room if they fit with cited evidence. Otherwise add names alongside the fitted passages. */
  private fitResult(room: number, missing: Map<string, DealDoc>, hasFindings: boolean) {
    const retry = this.retryNames(missing, room);
    if (!retry.names || !hasFindings) {
      return { names: retry.names, found: this.boundedFindings(room - retry.names.length) };
    }
    if (retry.count === missing.size) {
      const found = this.boundedFindings(room - retry.names.length);
      if (found.shown.size) return { names: retry.names, found };
    }
    const found = this.boundedFindings(room);
    return { names: this.retryNames(missing, room - found.used).names, found };
  }

  /** Only batches that resolved their attachments know which files were unavailable. */
  private unavailableFiles(): Map<string, DealDoc> {
    const available = new Set(this.outcomes.flatMap(({ attached }) => attached ? [...attached] : []));
    const attempted = this.batches.flatMap((batch, index) => this.outcomes[index]?.attached ? batch.recs : []);
    const unavailable = attempted.filter((doc) => !available.has(dealDocKey(doc)));
    return new Map(unavailable.map((doc) => [dealDocKey(doc), doc]));
  }

  /** Each name uses its actual length. Skip longer paths so shorter ones can still fit. */
  private retryNames(missing: Map<string, DealDoc>, room: number): { names: string; count: number } {
    const heading = '\nUnavailable files:';
    const lines: string[] = [];
    let left = room - heading.length;
    for (const doc of missing.values()) {
      const line = `\n- ${this.run.idOf(doc)} (${this.run.kit.where(doc.rec)})`;
      if (line.length <= left) {
        lines.push(line);
        left -= line.length;
      }
    }
    return { names: lines.length ? heading + lines.join('') : '', count: lines.length };
  }

  /**
   * What was found, within `room` characters: in full for the first half of it, then by its places alone; a batch
   * past it is counted, and its documents are not listed to the model, so the prompt stays bounded however large the
   * folder. The line counting them takes room too, so the findings are fitted again until it fits beside them.
   */
  private boundedFindings(room: number): FittedFindings {
    let reserve = 0;
    let fit = this.fitFindings(room);
    // fewer findings fit beside a longer line, which counts more of them: the reserve only grows, up to the line that
    // counts every batch, so this ends with the line within what it reserved
    while (fit.over.length && reserve < moreCost(fit.over.length)) {
      reserve = moreCost(fit.over.length);
      fit = this.fitFindings(room - reserve);
    }
    if (fit.over.length) {
      fit.lines.push(moreLine(fit.over.length));
      fit.used += moreCost(fit.over.length);
    }
    return fit;
  }

  /**
   * the batches' findings that fit `room`, each line with the line break before it and the documents it newly lists;
   * past it, the new documents of each batch left over
   */
  private fitFindings(room: number): FittedFindings {
    let used = 0;
    const lines: string[] = [];
    const over: Sent[][] = [];
    const shown = new Set<Sent>();
    let listed = false;
    for (const finding of this.findings) {
      if (!finding) continue;
      const full = `${finding.at}: ${finding.ids}. ${finding.text}`;
      const short = `${finding.at}: passages at ${finding.places}.`;
      const newDocs = finding.cited.filter((doc) => !this.before.has(doc) && !shown.has(doc));
      const heading = !listed && newDocs.length ? LISTING_HEADING_CHARS : 0;
      const listing = newDocs.reduce((sum, doc) => sum + this.run.docLine(doc).length + 1, heading);
      const line = fittingLine(full, short, used + 1 + listing, room);
      if (line) {
        lines.push(line);
        used += 1 + line.length + listing;
        listed ||= newDocs.length > 0;
        for (const doc of finding.cited) shown.add(doc);
      } else {
        over.push(newDocs);
      }
    }
    return { lines, over, shown, used };
  }
}

function readCoverage(read: number, requested: number): string {
  if (read < requested) return `${read} of ${requested} were read`;
  if (read === 1) return '1 was read';
  return `${read} were read`;
}

/** what the line counting the batches past the room adds to the result, with the line break before it */
function moreCost(over: number): number {
  return 1 + moreLine(over).length;
}

/** the line counting the batches that found something past the room */
function moreLine(over: number): string {
  return `${over} more ${noun(over, 'batch', 'batches')} found passages, past what fits here: search the folder for `
    + 'what they hold.';
}

/**
 * the line that fits the room after `used` characters: in full within half of it, else by its places within all of it
 */
function fittingLine(full: string, short: string, used: number, room: number): string {
  if (used + full.length <= room / 2) return full;
  return used + short.length <= room ? short : '';
}

/** a step done, with its result */
function finish(step: ResearchStep, result: string): void {
  Object.assign(step, { result, done: true });
}
