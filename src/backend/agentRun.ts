/**
 * One answer of the chat agent (agent.ts) as it is worked out: the documents a model was given, cited by id, the
 * steps returned through the catalog, what each tool found for the main session, and the read tool, which attaches files to
 * the main session's next turn.
 */
import { parseCited, renderCited } from '../domain/cite';
import { unavailableSource } from './presence';
import type { ModelThread, ResearchStep } from '../ports';
import type { Source } from '../domain/model';
import { oneLine } from '../domain/whitespace';
import type { DocRecord } from './documents';
import type { AgentKit, AgentQuestion, DealDoc, Run, Sent } from './agentKit';
import { questionIdsIn } from './qaRow';
import { docHandle, documentHandlesIn, type ListedRef, listedDocumentRef, pathWithHandle } from './recordIds';
import { batchesOf, sameDoc } from './agentBatches';
import { asData } from './documentData';
import { readJson } from './lenient';
import { familyNoteFor } from './agentTree';
import { fittedFamilyBlocks, type TreeKit } from './agentTreeKit';
import {
  documentListingPart, extendPreparation, type familyPresencePart, preparedHandles, preparedPresent,
  sourceKey, type Preparation,
} from './presentSources';
import {
  addReads, callScope, currentCall, readsOfTurn, unreadInTurn, withoutListedHandles, withoutListedReads,
  withoutMemoryArguments,
} from './agentCalls';
import { RunLedger, type Entry } from './agentLedger';
import type { Family } from './families';
import { joinReads } from './agentRangeJoin';
import { resolveReadNames } from './agentWorkbookRead';
import { wholeWorkbookPage, type WorkbookPage } from './modelWorkbook';

type DealDocRef = { dealId: string; rec: { docId: string } };

/** a document's key across deals, as a folder read keeps what it has read */
export const dealDocKey = (doc: { dealId: string; rec: DocRecord }) => `${doc.dealId}|${doc.rec.docId}`;
/** whether a source cites this document */
export const cites = (source: Source, doc: Sent) => source.dealId === doc.dealId && source.docId === doc.rec.docId;
/** a source as a step shows it: where it is and the words it quotes */
export const foundAt = (source: Source) =>
  ({ where: `${source.doc}, ${source.loc}`, quote: source.quote ? `“${oneLine(source.quote)}”` : '' });
const NAME_A_DOCUMENT = 'Name a document by its path as listed, '
  + 'or by the code on the lines that open and close its entry.';

/** a text's [^n] markers as the main session reads them: the id and place of the source each one names */
export const withPlaces = (text: string, ids: string[], sources: Source[]) =>
  renderCited(parseCited(text).map((token) => {
    if (typeof token === 'string') return token;
    if (!('cite' in token)) return token;
    const source = sources[token.cite - 1];
    return source ? `[${ids[token.cite - 1] ?? '?'} ${source.loc}]` : token;
  }));

export class UnreadQaLog extends Error {}

export class AgentRun {
  /** every document a model was given in this conversation: what may be cited */
  readonly opened: Sent[] = [];
  /** every question a model was shown in this conversation, by id: the only ones its answers may name (#1665) */
  readonly questionsShown = new Set<string>();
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
  /** documents selected by read that have not yet reached a model */
  private readonly pendingRead = new Set<Sent>();
  /** the document each "Reviewed" step is for, so that its cited places are paired by document, never by name */
  readonly stepDoc = new Map<ResearchStep, Sent>();
  /** what each tool found, in order: what the main session is told it has done so far */
  readonly ledger = new RunLedger();
  /** the searches made in this run, so that the same one is not made twice */
  readonly searched = new Set<string>();
  /** the check agent's finds, each with how many documents answered it: the trail an item left open is shown */
  readonly finds: { q: string; n: number }[] = [];
  /** the closed folders those finds matched documents in */
  readonly closed = new Set<string>();
  /** what the main session has learned so far, as it last wrote it */
  notes = '';
  /** the documents a read may name, when that is fewer than the deals' records (the check agent's) */
  readable: DealDoc[] | undefined;
  private readonly trees = new Map<string, TreeKit>();
  private readonly shownFamilies = new Set<Family>();
  private readonly familyParts = new Map<string, ReturnType<typeof familyPresencePart>>();
  /**
   * handles shown to the model in a tool result or listing (#1685): a read may use one, a citation needs an opened
   * document; kept with the conversation like the opened documents, so a follow-up question can still read them
   */
  private readonly listedHandles = new Set<string>();
  /** formatted handles, including labels that may be left out when fitting a result */
  private readonly formattedHandles = new Set<string>();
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
  ) {
    if (!kit.talk) return;
    this.keepOpened(question.thread?.opened ?? []);
    for (const id of question.thread?.questions ?? []) this.questionsShown.add(id);
    for (const handle of question.thread?.listedHandles ?? []) this.listedHandles.add(handle);
  }

  /** The handles to keep for the next question, if any. */
  keptListedHandles(preparation?: Preparation): string[] | undefined {
    const shown = preparedHandles([...this.listedHandles], preparation, (doc) => this.idOf(doc));
    return shown.length ? shown : undefined;
  }

  /**
   * whether the run's prompts name each document with its deal (#1162): whenever the conversation may span deals (asked
   * on Home), however many it spans now, so that a later turn names a document by the id it was first shown by
   */
  get spansDeals(): boolean {
    return this.question.withDeal;
  }

  /** the id a document is cited by in this run's prompts */
  idOf(doc: DealDocRef): string {
    return docHandle(doc, this.spansDeals);
  }

  /** The displayed path, and its handle when shared. Track it in case the main model sees the listing. */
  readonly listedRef = listedDocumentRef(
    () => this.readRecords(),
    (rec, dealId) => this.kit.where(rec, dealId),
    (doc) => {
      const handle = this.idOf(doc);
      this.formattedHandles.add(handle);
      return handle;
    },
  );

  /** the displayed path and, if shared, the handle a read can use */
  retryRef(doc: DealDoc): ListedRef {
    const { dealId, rec } = doc;
    if (this.kit.shut?.(dealId, [rec.docId]).has(rec.docId)) return { path: 'A document in a closed folder' };
    return this.listedRef(this.kit.where(doc.rec, doc.dealId), doc);
  }

  /** the same as one text: the path, then `(id: handle)` when shared */
  retryPath(doc: DealDoc): string {
    return pathWithHandle(this.retryRef(doc));
  }

  /** remember only formatted handles that survived into the text the model gets */
  noteListing(text: string, listedHandles: readonly string[] = []): void {
    for (const handle of listedHandles) this.listedHandles.add(handle);
    for (const handle of this.handlesInListing(text)) this.listedHandles.add(handle);
  }

  handlesInListing(text: string): string[] {
    if (!this.formattedHandles.size) return [];
    // an entry's handle is the code on its begin line, or its label when the text forced a stable code (asRecord)
    return [...text.matchAll(/ \(id: ([^)]+)\)|^BEGIN DOCUMENT TEXT (?:\S+ \((\S+)\)|(\S+))$/gm)]
      .map(([, pathHandle, labelHandle, codeHandle]) => pathHandle ?? labelHandle ?? codeHandle)
      .filter((handle) => this.formattedHandles.has(handle));
  }

  /** A fitted folder excerpt may mention a batch's listed handle without its path (#1685). */
  noteExcerptHandles(text: string): void {
    if (!this.formattedHandles.size) return;
    for (const handle of documentHandlesIn(text)) {
      if (this.formattedHandles.has(handle)) this.listedHandles.add(handle);
    }
  }

  set rerunResult(rerun: (() => void) | undefined) {
    callScope().rerun = rerun;
  }

  addToolResult(
    call: string, text: string, pinned = false,
    from: { callAt?: number; rerun?: () => void; failed?: boolean; isError?: boolean } = {},
  ): Entry {
    this.noteListing(text);
    return this.ledger.add(call, text, from.rerun, pinned, from.callAt, from.failed, from.isError);
  }

  /** handles shown in listings are valid read arguments before their documents can be cited */
  textForIdCheck(text: string, keys: string[], preparation?: Preparation, memory = false): string {
    const shown = new Set(this.keptListedHandles(preparation));
    if (!shown.size && !memory) return text;
    const reply = readJson(text, keys);
    const single = memory ? withoutMemoryArguments(reply) : reply;
    if (single !== reply) return JSON.stringify(single);
    if (shown.size && reply?.tool === 'read') return JSON.stringify(withoutListedReads(reply, shown));
    // A list of calls reaches the same check: native calls (ai.ts checkedText) and in-line calls (agentCalls.ts)
    const calls = reply?.[keys[0]];
    if (!Array.isArray(calls)) return text;
    const checked = calls.map((call) => {
      const withKnownReads = withoutListedHandles(call, shown);
      return memory ? withoutMemoryArguments(withKnownReads) : withKnownReads;
    });
    return JSON.stringify({ ...reply, [keys[0]]: checked });
  }

  private readRecords(): DealDoc[] {
    return this.readable ?? this.question.deals.flatMap((dealId) =>
      this.kit.records(dealId).map((rec) => ({ dealId, rec })));
  }

  /** One access-projected tree and its indexes per deal in this run (#1805). */
  treeFor(dealId: string): TreeKit | undefined {
    if (!this.kit.tree) return undefined;
    let tree = this.trees.get(dealId);
    if (!tree) {
      tree = this.kit.tree(dealId);
      this.trees.set(dealId, tree);
    }
    return tree;
  }

  private listedDoc(doc: DealDocRef) {
    return this.treeFor(doc.dealId)?.docsById.get(doc.rec.docId);
  }

  familyNote(doc: DealDocRef): string {
    return familyNoteFor(this.listedDoc(doc));
  }

  /** Put the complete set of authorized clues for each represented family in the tool result (#1805). */
  familyBlocks(docs: Iterable<DealDocRef>, room = Infinity): string {
    const fitted = this.fitFamilyBlocks(docs, room);
    fitted.keep();
    return fitted.text;
  }

  fitFamilyBlocks(docs: Iterable<DealDocRef>, room: number) {
    const fitted = fittedFamilyBlocks(docs, room, (dealId) => this.treeFor(dealId), (doc) => this.idOf(doc));
    return { text: fitted.text, keep: () => this.keepFamilies(fitted.shown) };
  }

  private keepFamilies(shown: ReturnType<typeof fittedFamilyBlocks>['shown']) {
    for (const { prepared, family, tree, handle } of shown) {
      this.familyParts.set(prepared.part.text, prepared);
      this.shownFamilies.add(family);
      for (const draft of family.drafts) {
        if (tree.docsById.has(draft.docId)) this.formattedHandles.add(handle(draft.docId));
      }
    }
  }

  /** Keep the source identities of earlier opens and family clues carried into a turn. */
  prepareTurn(preparation: Preparation, docLine: (doc: Sent) => string): void {
    const open = this.shown();
    // A kept provider conversation can still hold a copy after its deal record disappears (#417).
    const departed = this.gone.map(({ dealId, docId }) => ({ dealId, rec: { docId } }));
    const families = [...this.familyParts.values()];
    const parts = open.map((doc) => documentListingPart(doc.dealId, doc.rec.docId, docLine(doc)));
    extendPreparation(
      preparation, [...open, ...departed, ...families.flatMap(({ sources }) => sources)],
      [...parts, ...families.map(({ part }) => part)],
    );
  }

  /** a document as listed to the main model, by the handle it cites */
  docLine(doc: Sent, reserveFamilyNote = false): string {
    const pages = doc.rec.pages ? ` (${doc.rec.pages} pages)` : '';
    const listed = this.listedDoc(doc);
    const family = listed?.family?.details;
    const hasBlock = reserveFamilyNote || (family !== undefined && this.shownFamilies.has(family));
    const note = familyNoteFor(listed, hasBlock);
    return `${this.idOf(doc)}: ${this.kit.where(doc.rec, doc.dealId)}${pages}${note}`;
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
      const doc: Sent = { dealId: kept.dealId, rec };
      if (kept.wholeWorkbook) doc.workbook = wholeWorkbookPage('', kept.shown);
      else if (kept.shown) doc.workbook = { text: '', remaining: [], partial: true, shown: kept.shown };
      if (this.opened.some((x) => sameDoc(x, doc))) continue;
      this.opened.push(doc);
      if (!kept.listed) this.quiet.add(doc);
    }
  }

  /** a document a model is given in this run, opened if it was not yet */
  open(dealId: string, rec: DocRecord, listed = true): Sent {
    let sent = this.opened.find((x) => sameDoc(x, { dealId, rec }));
    if (!sent) {
      sent = { dealId, rec };
      this.opened.push(sent);
      if (!listed) this.quiet.add(sent);
    }
    this.touched.add(sent);
    if (listed) this.quiet.delete(sent);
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
      if (numbers.size === named.length) break;
      const questions = await this.kit.questions(dealId);
      if (!questions) throw new UnreadQaLog();
      for (const record of questions) {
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
    return currentCall()?.room ?? (this.pages.limit - this.held()) / 2;
  }

  /** a tool's result that declines the call as asked: the loop counts it toward stopping a call that keeps failing */
  refuse(text: string): string {
    callScope().declined = true;
    return text;
  }

  /** a new step, shown as being worked on */
  step(s: Omit<ResearchStep, 'done' | 'result'>): ResearchStep {
    const made: ResearchStep = { ...s, result: '', done: false };
    this.steps.push(made);
    return made;
  }

  /** the read tool: attach documents to the main session from its next turn; what it found, for the prompt */
  read(named: string[], width: number): string {
    const { picked, missing } = this.pickRead(named);
    const kept = readsOfTurn(this.whole).length;
    const result = this.readDocs(picked, width, missing);
    return this.whole.length > kept ? result : this.refuse(result);
  }

  pickRead(named: string[]) {
    return resolveReadNames(named, this.opened, this.readRecords(), (doc) => this.idOf(doc), this.kit.where);
  }

  /**
   * attach these documents, the first batch of them (`batchesOf`: a blackline with its clean draft, a batch ended
   * before a pair would overflow it), and name every one left for the model to ask for again; only the attached are
   * opened, so only they count as searched and may be cited (#1213)
   */
  readDocs(docs: DealDoc[], width: number, missing: string[] = []): string {
    return this.attachReadBatch(docs, this.firstReadBatch(docs, width), width, missing);
  }

  readHeading(): string {
    if (!this.whole.length) return '';
    return this.whole.some(({ workbook }) => workbook?.partial)
      ? 'Given to you with this message:\n' : 'Given to you whole with this message:\n';
  }

  firstReadBatch(docs: DealDoc[], width: number, ranged = false) {
    const left = unreadInTurn(this.whole, docs, width, ranged);
    // the turn's width is used up: batchesOf puts a first document in a batch whatever its width
    if (!left.width) return [];
    return batchesOf(left.docs, this.kit.cleanDrafts, left.width)[0]?.recs ?? [];
  }

  attachReadBatch(
    docs: DealDoc[], batch: DealDoc[], width: number, missing: string[], workbooks = new Map<DealDoc, WorkbookPage>(),
  ): string {
    const chosen = batch.map((doc) => this.selectForRead(doc, workbooks.get(doc)));
    // a second sheet or range of a workbook this turn already attached joins its page (decision: reads in a turn)
    const { kept, mine } = joinReads(readsOfTurn(this.whole), chosen);
    this.whole = addReads(kept, mine);
    for (const s of mine) {
      const pages = s.rec.pages ? `${s.rec.pages} pages` : '';
      const step: ResearchStep = { kind: 'read', text: `Reviewed ${s.rec.name}`, result: pages, done: true };
      this.steps.push(step);
      this.stepDoc.set(step, s);
    }
    const selected = this.readableHandles(mine);
    const requested = selected.length ? `You asked to read ${selected.join(', ')}.`
      : 'No document was attached.';
    const left = this.readableHandles(docs.filter((doc) => !this.whole.some((sent) => sameDoc(sent, doc))));
    for (const handle of [...selected, ...left]) this.listedHandles.add(handle);
    const notAttached = left.length
      ? ` Not attached: ${left.join('; ')}. Ask for them next, by id: ${width} at most at a time.`
      : '';
    const notFound = missing.length ? ` Not found:\n${asData(missing.join('; '))}\n${NAME_A_DOCUMENT}` : '';
    return `${this.chosenReadNotes(mine)}${requested}${notAttached}${notFound}${this.familyBlocks(mine)}`;
  }

  /** Closed documents are not named in the read tool's model-facing summary. */
  private readableHandles(docs: DealDoc[]): string[] {
    const shut = new Map<string, ReadonlyMap<string, string>>();
    for (const dealId of new Set(docs.map((doc) => doc.dealId))) {
      const ids = docs.filter((doc) => doc.dealId === dealId).map(({ rec }) => rec.docId);
      const closed = this.kit.shut?.(dealId, ids);
      if (closed?.size) shut.set(dealId, closed);
    }
    return docs.filter(({ dealId, rec }) => !shut.get(dealId)?.has(rec.docId)).map((doc) => this.idOf(doc));
  }

  /** A read keeps the requested attachment when a person chose a different current draft (#1805). */
  private chosenReadNotes(docs: Sent[]): string {
    const choices = new Set<string>();
    for (const doc of docs) {
      const family = this.listedDoc(doc)?.family?.details;
      const chosen = family?.chosen ? family.selectedDocId : null;
      if (chosen && chosen !== doc.rec.docId) {
        choices.add(this.idOf({ dealId: doc.dealId, rec: { docId: chosen } }));
      }
    }
    for (const handle of choices) this.listedHandles.add(handle);
    return [...choices].map((handle) => `Note: a person chose ${handle} as the current draft.\n`).join('');
  }

  private selectForRead(doc: DealDoc, workbook?: WorkbookPage): Sent {
    const alreadyOpened = this.opened.some((sent) => sameDoc(doc, sent));
    const sent = this.open(doc.dealId, doc.rec, false);
    if (!alreadyOpened) this.pendingRead.add(sent);
    // Confirmed coverage can describe several earlier attachments, not the file being requested.
    return workbook || sent.workbook ? { ...sent, workbook } : sent;
  }

  /** A file absent during preparation or a retry remains visible as a named omission in the result. */
  noteUnavailable(preparation: Preparation, selected: Sent[], sent: Sent[]): void {
    const known = [...selected, ...sent, ...preparation.sources];
    const missing = new Map(preparation.missing);
    for (const doc of selected) {
      const key = sourceKey(doc.dealId, doc.rec.docId);
      if (!sent.some((file) => sameDoc(file, doc)) && !missing.has(key)) {
        missing.set(key, unavailableSource(doc.rec.name));
      }
    }
    for (const [key, reason] of missing) {
      const doc = known.find(({ dealId, rec }) => sourceKey(dealId, rec.docId) === key);
      if (doc) this.forgetUnavailable(doc);
      if (doc && preparation.missing.has(key)) this.listedHandles.delete(this.idOf(doc));
      if (!this.steps.some(({ text }) => text === reason)) {
        this.steps.push({ kind: 'read', text: reason, result: 'Not sent', done: true });
      }
    }
  }

  /** A source the presence check rejected is no longer a reviewed or citable document in this run. */
  private forgetUnavailable(doc: DealDocRef): void {
    for (const touched of this.touched) {
      if (sameDoc(touched, doc)) this.touched.delete(touched);
    }
    for (let openedAt = this.opened.length - 1; openedAt >= 0; openedAt--) {
      if (sameDoc(this.opened[openedAt], doc)) this.opened.splice(openedAt, 1);
    }
    for (const [step, reviewed] of this.stepDoc) {
      if (!sameDoc(reviewed, doc)) continue;
      const stepAt = this.steps.indexOf(step);
      if (stepAt >= 0) this.steps.splice(stepAt, 1);
      this.stepDoc.delete(step);
    }
  }

  /** An upload error stops the turn before the pending review steps can be completed. */
  discardPendingReads(): void {
    for (const doc of this.pendingRead) this.forgetUnavailable(doc);
    this.pendingRead.clear();
    this.whole = [];
  }

  /** List the files in this request while keeping workbook citation coverage pending. */
  listRead(got: Sent[]): void {
    this.whole = got;
    for (const doc of this.pendingRead) {
      if (got.some((file) => sameDoc(file, doc))) this.quiet.delete(doc);
    }
  }

  /** keep a previously opened document citable if a later attachment fails */
  confirmRead(got: Sent[], preparation?: Preparation): void {
    const present = got.filter(({ dealId, rec }) => preparedPresent(preparation, dealId, rec.docId));
    for (const doc of present) {
      const opened = this.open(doc.dealId, doc.rec);
      opened.workbook = withEarlierCoverage(opened.workbook, doc.workbook);
    }
    for (const doc of this.pendingRead) {
      if (present.some((sent) => sameDoc(sent, doc))) continue;
      this.quiet.delete(doc);
      this.opened.splice(this.opened.indexOf(doc), 1);
      this.touched.delete(doc);
    }
    this.pendingRead.clear();
    this.whole = present;
  }
}

/** Keep all cells shown so far, bounded by a known whole read (#2248). */
export function withEarlierCoverage(earlier?: WorkbookPage, page?: WorkbookPage): WorkbookPage | undefined {
  if (!page || (earlier?.whole && page.whole && !page.shown)) return earlier;
  if (earlier?.whole && !page.whole) return { ...page, whole: true, shown: earlier.shown, remaining: [] };
  if (page.whole || !earlier?.shown || !page.shown) return page;
  return { ...page, shown: [...earlier.shown, ...page.shown] };
}
