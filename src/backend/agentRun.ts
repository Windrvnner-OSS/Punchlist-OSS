/**
 * One answer of the chat agent (agent.ts) as it is worked out: the documents a model was given, cited by id, the
 * steps the window shows, what each tool found for the main session, and the read tool, which attaches documents to
 * the main session's next turn.
 */
import type { ModelThread, ResearchStep } from '../ports';
import type { Source } from '../domain/model';
import type { DocRecord } from './documents';
import type { AgentKit, AgentQuestion, DealDoc, ExtraPair, Run, Sent } from './agentKit';
import { oneLine } from './agentPrompts';
import { questionIdsIn } from './qaRow';
import { docHandle } from './recordIds';
import { batchesOf, sameDoc } from './agentBatches';

/** a document's key across deals, as a folder read keeps what it has read */
export const dealDocKey = (doc: { dealId: string; rec: DocRecord }) => `${doc.dealId}|${doc.rec.docId}`;
/** whether a source cites this document */
export const cites = (source: Source, doc: Sent) => source.dealId === doc.dealId && source.docId === doc.rec.docId;
/** a source as a step shows it: where it is and the words it quotes */
export const foundAt = (source: Source) =>
  ({ where: `${source.doc}, ${source.loc}`, quote: source.quote ? `“${oneLine(source.quote)}”` : '' });
/** a text's [n] markers as the main session reads them: the id and place of the source each one names */
export const withPlaces = (text: string, ids: string[], sources: Source[]) =>
  text.replace(/\[(\d+)\]/g, (_m, n) => `[${ids[+n - 1] ?? '?'} ${sources[+n - 1]?.loc ?? ''}]`);

/** The files and read result to show for this turn before its reply is accepted. */
export type AttachmentView = {
  got: Sent[];
  opened: Sent[];
  shown: Sent[];
  done: string[];
  extraPair?: ExtraPair;
};

export class AgentRun {
  /** every document a model was given in this conversation: what may be cited */
  readonly opened: Sent[] = [];
  /** those given in this run: what "N of M documents searched" counts */
  readonly touched = new Set<Sent>();
  /**
   * documents a folder read gave a model that said nothing on it: not listed to the main session, to keep its prompt
   * small (they can still be cited or read by path)
   */
  readonly quiet = new Set<Sent>();
  /** documents the conversation opened that are no longer here: kept with it */
  readonly gone: ModelThread['opened'] = [];
  /** the documents attached to the main session's turns, until the next read */
  whole: Sent[] = [];
  /** what each tool found, in order: what the main session is told it has done so far */
  readonly done: string[] = [];
  private readResult: number | undefined;
  /** The pair using the extra slot in the current read. */
  extraPair: ExtraPair | undefined;
  /** Exact retry targets for display paths that name more than one file. */
  private readonly retryDocs = new Map<string, DealDoc>();
  /** the searches made in this run, so that the same one is not made twice */
  readonly searched = new Set<string>();
  /** what the main session has learned so far, as it last wrote it */
  notes = '';
  /**
   * how many characters the model holds once the turn is sent again: the agent sets it, counting a kept conversation's
   * tokens (#480)
   */
  held: () => number = () => 0;
  /**
   * `pages`: how many a search gives at a time, documents (`width`) and findings or questions (`searchPage`), as the
   * agent's limits set them; `chars`: the most characters a page of findings or questions may hold (half of
   * `limit`, so that a page asked for by number is cut the same each time); `limit`: the characters a turn's prompt
   * may hold before the conversation is compacted
   */
  constructor(
    readonly kit: AgentKit,
    readonly question: AgentQuestion,
    readonly progress: Run,
    readonly pages: { width: number; searchPage: number; chars: number; limit: number },
    private readonly pairSlot = false,
  ) {
    if (kit.talk) this.keepOpened(question.thread?.opened ?? []);
  }

  /**
   * whether the run's prompts name each document with its deal (#1162): whenever the conversation may span deals (asked
   * on Home), however many it spans now, so that a later turn names a document by the id it was first shown by
   */
  get spansDeals(): boolean {
    return this.question.withDeal;
  }

  /** the id a document is cited by in this run's prompts */
  idOf(doc: DealDoc): string {
    return docHandle(doc, this.spansDeals);
  }

  /** a document as listed to the main model, by the handle it cites */
  docLine(doc: Sent): string {
    const pages = doc.rec.pages ? ` (${doc.rec.pages} pages)` : '';
    return `${this.idOf(doc)}: ${this.kit.where(doc.rec)}${pages}`;
  }

  get steps(): ResearchStep[] {
    return this.progress.steps;
  }

  /** a kept conversation already showed the model some documents: they may still be cited, by their ids */
  private keepOpened(opened: ModelThread['opened']): void {
    const deals = this.question.deals;
    for (const kept of opened) {
      const rec = deals.includes(kept.dealId)
        ? this.kit.records(kept.dealId).find((r) => r.docId === kept.docId)
        : undefined;
      if (!rec) {
        this.gone.push(kept);
        continue;
      }
      const doc = { dealId: kept.dealId, rec };
      if (!this.opened.some((x) => sameDoc(x, doc))) this.opened.push(doc);
    }
  }

  /** a document a model is given in this run, opened if it was not yet */
  open(dealId: string, rec: DocRecord): Sent {
    let sent = this.opened.find((x) => sameDoc(x, { dealId, rec }));
    if (!sent) {
      sent = { dealId, rec };
      this.opened.push(sent);
    }
    this.touched.add(sent);
    this.quiet.delete(sent);
    return sent;
  }

  /**
   * The number each question named in `texts` has now in the run's deals, by its record id, so that a question
   * renumbered since the model was shown it is named by its new number; a question no longer there has none (#1105)
   */
  async questionNumbers(texts: string[]): Promise<Map<string, number>> {
    const numbers = new Map<string, number>();
    const named = questionIdsIn(texts.join('\n'));
    if (!named.length) return numbers;
    for (const dealId of this.question.deals) {
      for (const record of (await this.kit.questions(dealId)) ?? []) {
        if (named.includes(record.id) && record.n !== undefined) numbers.set(record.id, record.n);
      }
    }
    return numbers;
  }

  /** the ids of the documents these sources cite, '?' for one not given to a model */
  idsOf(sources: Source[]): string[] {
    return sources.map((s) => {
      const doc = this.opened.find((x) => cites(s, x));
      return doc ? this.idOf(doc) : '?';
    });
  }

  /** the documents listed to the main session: those opened, less the quiet ones */
  shown(): Sent[] {
    return this.opened.filter((s) => !this.quiet.has(s));
  }

  /**
   * the most characters one tool result may add to the turn's prompt: half of what is left of the room before the
   * conversation is compacted, so earlier results and the next one together stay within it (#480)
   */
  room(): number {
    return (this.pages.limit - this.held()) / 2;
  }

  /** a new step, shown as being worked on */
  step(s: Omit<ResearchStep, 'done' | 'result'>): ResearchStep {
    const made: ResearchStep = { ...s, result: '', done: false };
    this.steps.push(made);
    return made;
  }

  /** the read tool: attach documents to the main session from its next turn; what it found, for the prompt */
  read(named: string[], width: number): string {
    const recs = this.dealDocuments();
    const picked: DealDoc[] = [];
    const missing: string[] = [];
    for (const name of named) {
      // a name is tried as the model wrote it first, so a document whose own name starts or ends with a bracket or
      // quote is found; only when nothing matches is the model's wrapping quote or bracket taken off
      const said = name.trim();
      const unwrapped = said.replace(/^["'`[]+|["'`\]]+$/g, '');
      const retry = this.retryDocs.get(unwrapped);
      const sent = this.opened.find((x) => this.idOf(x) === name)
        ?? (retry ? recs.find((doc) => sameDoc(doc, retry)) : this.byPath(said, recs) ?? this.byPath(unwrapped, recs));
      if (sent) picked.push(sent);
      else missing.push(unwrapped);
    }
    const queued = this.readFiles(picked, width);
    const notFound = missing.length
      ? `Not found: ${missing.join('; ')}. Name a document by its id or its path as listed.`
      : '';
    return [queued, notFound].filter(Boolean).join(' ');
  }

  /** Initial attachments and an explicit read use the same selection. */
  readFiles(picked: DealDoc[], width: number): string {
    const unique = [...new Map(picked.map((doc) => [dealDocKey(doc), doc])).values()];
    if (!this.pairSlot) return this.fillRead(unique, width);
    const batch = batchesOf(unique, this.kit.cleanDrafts, width, true)[0];
    this.whole = batch?.recs ?? [];
    this.extraPair = batch?.extraPair;
    this.readResult = this.done.length;
    const deferred = this.notSent(unique, this.whole);
    return deferred.length ? `Deferred to another read: ${this.retryNames(deferred)}.` : '';
  }

  /** A provisional list for citation checks and tool results. Only a usable reply commits it. */
  attachmentView(got: Sent[]): AttachmentView {
    const opened = this.pairSlot ? [...this.opened, ...this.notSent(got, this.opened)] : this.opened;
    const shown = opened.filter((doc) =>
      !this.quiet.has(doc) || (this.pairSlot && got.some((file) => sameDoc(file, doc))));
    const done = [...this.done];
    if (this.readResult !== undefined) {
      const sent = got.length ? `Attached for reading: ${got.map((doc) => this.idOf(doc)).join(', ')}.`
        : 'No document was attached.';
      const missing = this.notSent(this.whole, got);
      const unavailable = missing.length ? `Could not be attached: ${this.retryNames(missing)}.` : '';
      done[this.readResult] = [sent, done[this.readResult], unavailable].filter(Boolean).join(' ');
    }
    const extraPair = this.whole.length === got.length ? this.extraPair : undefined;
    return { got, opened, shown, done, extraPair };
  }

  get readPending(): boolean {
    return this.readResult !== undefined;
  }

  finishRead(view: AttachmentView): void {
    this.whole = view.got;
    this.extraPair = view.extraPair;
    if (this.readResult === undefined) return;
    this.done[this.readResult] = view.done[this.readResult];
    this.readResult = undefined;
    this.recordRead(view.got);
  }

  private notSent(docs: DealDoc[], sent: DealDoc[]): DealDoc[] {
    return docs.filter((doc) => !sent.some((file) => sameDoc(file, doc)));
  }

  readPaths(docs: DealDoc[]): string {
    return docs.map(({ rec }) => this.kit.where(rec)).join(' and ');
  }

  private dealDocuments(): DealDoc[] {
    return this.question.deals.flatMap((dealId) => this.kit.records(dealId).map((rec) => ({ dealId, rec })));
  }

  /** Use the document's exact identity when its path alone could retry a different file (#1213). */
  private retryNames(docs: DealDoc[]): string {
    const records = this.dealDocuments();
    return docs.map((doc) => {
      const path = this.kit.where(doc.rec);
      const low = path.toLowerCase();
      const shared = records.some((other) => !sameDoc(doc, other) && this.matchesPath(low, other));
      if (!shared) return path;
      // Retry handles are distinct from citation ids for documents already opened.
      const handle = `retry/${doc.dealId}/${doc.rec.docId.replace(/^doc_/, '')}`;
      this.retryDocs.set(handle, doc);
      return `${path} (read by ${handle})`;
    }).join('; ');
  }

  private recordRead(docs: DealDoc[]): void {
    for (const { dealId, rec } of docs) {
      this.open(dealId, rec);
      const pages = rec.pages ? `${rec.pages} pages` : '';
      this.steps.push({ kind: 'read', text: `Reviewed ${rec.name}`, result: pages, done: true });
    }
  }

  /** The Diligence gap filler keeps its existing read path and width. */
  private fillRead(picked: DealDoc[], width: number): string {
    const paired = this.withCleanDrafts(picked.map(({ dealId, rec }) => this.open(dealId, rec)));
    this.whole = paired.slice(0, width);
    this.recordRead(this.whole);
    const attached = this.whole.length
      ? `You asked to read ${this.whole.map((s) => this.idOf(s)).join(', ')}: they are attached to this message.`
      : 'No document was attached.';
    const capped = picked.length > width ? ` Only the first ${width} were attached: ${width} at most at a time.` : '';
    return `${attached}${capped}`;
  }

  /** a document named by its whole path or its whole file name, in any case; anything else is not found */
  private byPath(said: string, recs: DealDoc[]): DealDoc | undefined {
    return recs.find((doc) => this.matchesPath(said.toLowerCase(), doc));
  }

  private matchesPath(low: string, { rec }: DealDoc): boolean {
    return this.kit.where(rec).toLowerCase() === low || rec.name.toLowerCase() === low;
  }

  /** these documents with each blackline's clean draft put just before it, each once */
  private withCleanDrafts(picked: Sent[]): Sent[] {
    if (!this.kit.cleanDrafts) return picked;
    const deals = new Set(picked.map((s) => s.dealId));
    const cleans = new Map([...deals].map((dealId) => [dealId, this.kit.cleanDrafts!(dealId)]));
    const paired = picked.flatMap((s) => {
      const clean = cleans.get(s.dealId)?.get(s.rec.docId);
      return clean ? [this.open(s.dealId, clean), s] : [s];
    });
    return paired.filter((s, i, all) => all.indexOf(s) === i);
  }
}
