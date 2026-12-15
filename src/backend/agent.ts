/**
 * The chat agent calls search, read, folder and brief until the selected model answers or the run ends.
 * Search and brief are paged. Folder reads run batches in priority order and record what each one found.
 * Files the person attaches and a finding's own documents are available from the first turn.
 *
 * Tool results stay in an ordered run ledger. Before each turn, a shared budget step counts the complete request or
 * the kept conversation plus its next message. Compaction summarizes older research and starts a fresh conversation.
 * The newest result and pasted-question results stay verbatim. The chat's earlier messages are kept separately.
 *
 * The run's tool stop scope cancels work in flight, while the final answer uses the caller's original signal.
 * An unfinished reply keeps its research notes separately. Every citation is still checked against opened documents.
 * A turn is one model reply and may carry several tool calls (agentCalls.ts): every call runs, the ones that write
 * shared run state one at a time in call order, the others side by side, and results go back in call order.
 * Tools are called natively by default, stepping down to JSON blocks in the reply, with the same
 * evidence checks in each mode.
 */
import { isDocumentAccessFailure } from './documentAccess';
import { prepareSources, type Preparation } from './presentSources';
import { readUnits, renderUnitParagraphs, UNIT_SHAPE } from './citationUnits';
import type { AnswerEnding } from '../domain/answerEnding';
import { NOT_STARTED_TOOL, callsProblem, recordCalls, runTurn, turnOf, type CallOutput } from './agentCalls';
import { STOPPED_TOOL } from './agentStop';
import { noted } from '../ports/errorNotes';
import { answerProblem } from './quoteCheck';
import { asData, DATA_RULE } from './documentData';
import { ok, fail, type Result } from '../domain/result';
import { causeOf, isEmptyReply, notRead, quotaResult } from './aiFailure';
import { isStopCut } from './stopCut';
import type { ChatSummary, MemoryChange, ModelThread, Research } from '../ports';
import type { Source } from '../domain/model';
import { chatTextWithOmissions, openChatAttachments } from './chatEvidence';
import { modelStrings, PARAGRAPH_SEAM, prose, list as listOf } from './lenient';
import { TOO_LONG_ASK, TOO_LONG_REPLY, withFewerChanges, type ChangeShare } from './limits';
import { control, SERVICE } from '../control';
import { keepsPlaces, type Fitted } from '../domain/cite';
import { agentLimits, codeOf, type AgentKit, type AgentOptions, type AgentQuestion } from './agentKit';
import type { Cited, FittedAnswer, Run, Sent } from './agentKit';
import { AgentRun, UnreadQaLog } from './agentRun';
import { readAgentDocuments } from './agentWorkbookRead';
import { catchUp, pageNumber, search, type What } from './agentSearch';
import { FolderMemory, FolderReader } from './agentFolder';
import { askTurn, KeptConversation, type Turn } from './agentTalk';
import { FAILED_TWICE, ToolFailures, unreadableCall } from './agentFailures';
import { UNREADABLE_CALL } from './service';
import {
  chatMemoryInstructions, inlineTools, nativeTools, promptTail, toolLoopRules, toolSpecs, unknownChatTool,
} from './agentPrompts';
import { questionsForIds } from './qaRow';
import { draftedQuestion, idsOnTheirOwn, offerOf } from './agentAnswerQuestions';
import { PastedQuestions } from '../domain/pastedQuestions';
import { docsUnusable } from './recordIds';
import { withMemoryDirectory } from './memoryDirectory';
import { memoryToolSpec, runMemoryCommand } from './memoryTool';
import type { BetaLocalFilesystemMemoryTool } from '@anthropic-ai/sdk/tools/memory/node';

export type { AgentKit, Cited, Sent, ToolMode } from './agentKit';

type Answered = {
  ending: AnswerEnding;
  notes?: string;
  text: string;
  sources: Source[];
  read: { docs: number; of: number };
  research: Research;
  thread?: ModelThread;
  /** the summary of the chat's older messages this answer was given with, to be kept with it */
  summary?: ChatSummary;
  /** the action the model offers under its answer, as it gave it: the app checks it (app/answerOffer.ts) */
  offer?: unknown;
  /** the question ids that stand on a line of their own in the answer's text, in order, as the model wrote them */
  named: string[];
  /** the questions the model took from what the person pasted (domain/pastedQuestions.ts) */
  questions?: string[];
  memory?: MemoryChange[];
  memoryNotes?: string[];
};
/** the agent's limits, its options with their defaults */
type Limits = ReturnType<typeof agentLimits> & { folderDocs: number };

/** the tools that write the run's shared state (read attachment, folder memory, pasted questions): one at a time */
const ONE_AT_A_TIME: ReadonlySet<string> = new Set(['read', 'folder', 'add_questions', memoryToolSpec.name]);

const SEARCHES: readonly What[] = ['documents', 'findings', 'qa', 'chat', 'all'];
export const replyShape = (idsOnly: boolean) =>
  `{"tool": …}, a list [{"tool": …}, …] or ` +
  `{"text": ${idsOnly ? '"…"' : UNIT_SHAPE}, "sources": […], "offer": {…}}`;
/** the fields a turn's reply is read for */
const REPLY_KEYS = ['tool', 'text'];

export function chatAgent(kit: AgentKit, opts: AgentOptions = {}) {
  const limits: Limits = {
    ...agentLimits(opts),
    folderDocs: Math.max(1, opts.folderDocs ?? control.limits.folderDocs),
  };
  /**
   * the steps of answers being worked on now, by run id, for the catalog to read; dropped when the answer is
   * given
   */
  const running = new Map<string, Run>();
  /** what the folder reads of earlier answers had read, and the large folders they asked the person about */
  const folders = new FolderMemory();

  async function answer(question: AgentQuestion): Promise<Result<Answered>> {
    const progress: Run = { steps: [], t0: kit.now(), stopped: false, toolStop: new AbortController() };
    if (question.runId) running.set(question.runId, progress);
    try {
      const work = (memory?: BetaLocalFilesystemMemoryTool) =>
        new Answering(kit, question, progress, limits, folders, memory).work();
      if (!question.memory || kit.gapSearch) return await work();
      const { result, changes, notes } = await withMemoryDirectory(question.memory, work);
      const memory = {
        ...(changes.length ? { memory: changes } : {}),
        ...(notes.length ? { memoryNotes: notes } : {}),
      };
      if (result.ok) return ok({ ...result.value, ...memory });
      return changes.length || notes.length ? fail({ ...result.error, agentMemory: memory }) : result;
    } finally {
      if (question.runId) running.delete(question.runId);
    }
  }

  return {
    answer,
    /** the steps an answer being worked on has taken so far; null when none is being worked on by that name */
    progress(runId: string): Research | null {
      const progress = running.get(runId);
      return progress ? { steps: progress.steps.map((s) => ({ ...s })), ms: kit.now() - progress.t0 } : null;
    },
    /**
     * the person stops an answer being worked on: it answers at once from what it has; false when none is being worked
     * on by that name
     */
    stop(runId: string): boolean {
      const progress = running.get(runId);
      if (!progress) return false;
      progress.stopped = true;
      progress.toolStop.abort(new Error(STOPPED_TOOL));
      return true;
    },
  };
}

/** one answer, worked out in turns of the main session */
class Answering {
  private readonly run: AgentRun;
  private readonly folders: FolderReader;
  private readonly conversation: KeptConversation;
  /** the turn being worked on, once the first has begun */
  private turnNow: Turn | undefined;
  /** the texts the model took from what the person pasted, once it has used the add_questions tool */
  private pasted: PastedQuestions | undefined;
  /** the tool calls the tools declined, so that a call declined twice ends the tools (decisions: the tool loop) */
  private readonly failures = new ToolFailures();

  private get memoryMode() {
    return this.memory && !Array.isArray(this.question.memory) ? 'view' : !!this.memory;
  }

  constructor(
    private readonly kit: AgentKit,
    private readonly question: AgentQuestion,
    progress: Run,
    private readonly limits: Limits,
    folderMemory: FolderMemory,
    private readonly memory?: BetaLocalFilesystemMemoryTool,
  ) {
    const { width, searchPage } = limits;
    const limit = limits.compactAt(question.model) * control.limits.charsPerToken;
    // Reserve the fixed instructions before dividing the remaining room between results and the next result.
    const tools = inlineTools(width, !!question.pasted, false, !!kit.prepareWorkbook, this.memoryMode);
    const instructions = Buffer.byteLength(tools + toolLoopRules(kit.rules) + DATA_RULE);
    const asked = Buffer.byteLength(`${question.about ?? ''}${question.message}`);
    const earlier = () => question.history
      ? Buffer.byteLength(question.history) : this.conversation.earlierBytes(limit);
    // read when a page is made: summarizing the chat frees what it held
    const pages = {
      width, searchPage, limit,
      get chars() { return Math.max(0, (limit - instructions - asked - earlier()) / 2); },
    };
    this.run = new AgentRun(kit, question, progress, pages);
    // what a tool result may add depends on what the model holds: a kept conversation's tokens count too (#480)
    this.run.held = () => this.held();
    this.folders = new FolderReader(this.run, folderMemory, limits);
    this.conversation = new KeptConversation(this.run, limits.compactAt);
  }

  /** how many characters the model holds once the turn is sent again: none before the first turn (#480) */
  private held(): number {
    if (!this.turnNow) return 0;
    return this.conversation.held(this.turnNow, control.limits.charsPerToken);
  }

  private answerBeforeCorrection?: { fitted: Fitted; finish: () => Promise<Result<Answered>> };

  /** whether the person has stopped the answer: read afresh each time, since they can stop it at any moment */
  private get stopped(): boolean {
    return this.run.progress.stopped;
  }

  /** the answer; a conversation it does not hand on in its thread is released (#2275) */
  async work(): Promise<Result<Answered>> {
    const result = await this.turns();
    if (!result.ok || !result.value.thread) this.conversation.release();
    return result;
  }

  private async turns(): Promise<Result<Answered>> {
    try {
      this.given = await openChatAttachments(this.kit, this.question, this.run, this.limits.width);
      for (let turnNumber = 1; turnNumber <= this.limits.turns; turnNumber++) {
        const answered = await this.turn(turnNumber);
        if (answered) return answered;
      }
      return notRead('The conversation ended without an answer.');      // not reached: the last turn always ends above
    } catch (e) {
      if (isDocumentAccessFailure(e)) return failure(e, this.kit.gapSearch);
      return this.answerBeforeCorrection?.finish() ?? failure(e, this.kit.gapSearch);
    }
  }

  private given: Awaited<ReturnType<typeof openChatAttachments>> = [];

  /** one turn of the main session: the answer when it gives one, else null once its tool has been used */
  private async turn(turnNumber: number): Promise<Result<Answered> | null> {
    const ending = this.turnEnding(turnNumber);
    // A turn refused as too long lists fewer tracked changes while it lists any (#1381).
    const reply = await withFewerChanges((share) => this.reply(turnNumber, ending !== undefined, share))
      .catch((error) => {
        this.run.discardPendingReads();
        throw error;
      });
    return reply ? this.handleTurnReply(reply, ending) : this.handleUnreadTurn(ending);
  }

  private turnEnding(turnNumber: number): AnswerEnding | undefined {
    if (this.stopped) {
      const { steps } = this.run;
      if (!steps.some((step) => step.kind === 'stop')) {
        steps.push({ kind: 'stop', text: 'Stopped', result: 'answered from what was found', done: true });
      }
      return 'stopped';
    }
    if (this.failures.tripped) return 'failedTwice';
    return turnNumber === this.limits.turns ? 'ranOut' : undefined;
  }

  private handleUnreadTurn(ending?: AnswerEnding): Result<Answered> | Promise<Result<Answered>> {
    if (this.answerBeforeCorrection) return this.answerBeforeCorrection.finish();
    if (ending && isEmptyReply(this.conversation.unreadWhy)) {
      noted(this.conversation.unreadWhy, 'finishing a chat without answer text');
      return this.unfinished(ending, this.run.notes);
    }
    return notRead(this.unreadCause());
  }

  private async handleTurnReply(reply: Record<string, unknown>, ending?: AnswerEnding) {
    const { run } = this;
    const turn = turnOf(reply);
    const answer = turn.answer ?? reply;
    const calls = turn.calls.length > 0;
    if (this.answerBeforeCorrection && (calls || !renderUnitParagraphs(readUnits(answer.text).units).length)) {
      return this.answerBeforeCorrection.finish();
    }
    if (!calls || ending) return this.answered(answer, ending);
    const notes = turn.notes;
    if (notes) run.notes = notes;
    const pinned = (tool: string) => tool === 'add_questions' && !!this.question.pasted;
    await runTurn(run, turn, (tool, call) => this.usedTool(tool, call), ONE_AT_A_TIME,
      (items) => recordCalls(run, this.failures, items, pinned));
    return null;
  }

  /**
   * the main session's reply to this turn, with the documents read so far and their tracked changes as `share`
   * leaves them
   */
  private async reply(turnNumber: number, last: boolean, share: ChangeShare): Promise<Record<string, unknown> | null> {
    const { kit, question, run } = this;
    const selected = run.whole;
    const { files, preparation = prepareSources([]), listing, got, listedHandles } =
      await kit.send(selected, run.spansDeals, share, (doc) => run.retryRef(doc), question.model, true);
    run.noteListing(listing, listedHandles);
    run.listRead(got);
    const turn = this.turnOf(turnNumber, last, files, listing, preparation);
    this.turnNow = turn;
    const reply = await askTurn(kit, question, this.conversation, turn, got);
    run.noteUnavailable(preparation, selected, got);
    return reply;
  }

  /** why the last turn gave no reply, as the cause of the failure that says so */
  private unreadCause(): string {
    const why = this.conversation.unreadWhy;
    return why ? causeOf(why) : 'The model gave no reply to the turn.';
  }

  /** the pieces of this turn's prompt */
  private turnOf(
    turnNumber: number, last: boolean, files: string[], listing: string, preparation: Preparation,
  ): Turn {
    const { kit } = this;
    const { width } = this.limits;
    const adding = !!this.question.pasted;
    const docLine = (s: Sent) => this.run.docLine(s);
    this.run.prepareTurn(preparation, docLine);
    const ending = this.stopped
      ? ' The person stopped the research: answer now from what you have, with no tool, and say what was not looked at.'
      : this.failures.tripped
        ? ` ${FAILED_TWICE} Answer now from what you have, with no tool, and say what was not looked at.`
      : last ? ' It is your last: answer now from what you have, with no tool.' : '';
    const turnLine = `This is turn ${turnNumber} of at most ${this.limits.turns}.${ending}`;
    const workbook = !!kit.prepareWorkbook;
    const memory = this.memoryMode;
    return {
      full: (history, research) => this.prompt(history, listing, turnLine, docLine, research),
      compact: true,
      files,
      preparation,
      listing,
      turnLine,
      resumeReminder: memory && turnNumber === 1 && !last ? ` ${chatMemoryInstructions(memory)}` : undefined,
      docLine,
      system: `${inlineTools(width, adding, kit.requireSearchAnswer, workbook, memory)}\n\n`
        + toolLoopRules(kit.rules),
      native: nativeTools(adding, kit.requireSearchAnswer, memory),
      specs: toolSpecs(width, adding, kit.requireSearchAnswer, workbook, memory),
      keys: REPLY_KEYS,
      shape: replyShape(!!kit.requireSearchAnswer),
      unusable: (text, reply) => this.namesUngiven(text, reply ?? null),
    };
  }

  /**
   * The reason a reply that names an id the conversation did not show the model gives for asking again (#1105, #1162,
   * #1665), or false: a document or question id it was not shown, or a citation of a document it did not open.
   * One it opened that is gone since counts as opened: `fit` drops its citation.
   */
  private namesUngiven(text: string, reply: Record<string, unknown> | null): string | false {
    const { kit, run } = this;
    const shape = callsProblem(text, reply);
    if (shape) return shape;
    const prepared = this.turnNow?.preparation;
    const check = docsUnusable(
      run.opened, run.spansDeals, REPLY_KEYS, kit.where, [...run.questionsShown],
      run.gone, run.keptListedHandles(prepared),
    );
    return check(run.textForIdCheck(text, REPLY_KEYS, prepared, !!this.memory));
  }

  /** the turn's whole prompt; `history`: with the conversation's earlier messages */
  private prompt(
    history: boolean, listing: string, turnLine: string, docLine: (s: Sent) => string,
    research = this.run.ledger.numbered(),
  ): string {
    const { question, run } = this;
    const earlier = history ? question.history || this.conversation.earlierPrompt() : '';
    // the turn's steps are numbered only to list them; nothing is mapped back by number (#1162)
    return [
      question.about ? `${question.about}\n` : '',
      earlier ? `Earlier in this conversation:\n${earlier}\n\n` : '',
      `Question: ${question.message}\n\n`,
      promptTail(run, { docLine, listing, showListing: listing !== '', research, turnLine }),
    ].join('');
  }

  /**
   * the add_questions tool: the model's list is checked as given, since a text the model changed is a text the person
   * did not write; what was taken goes back with the answer, and what the check says goes back to the model
   */
  private async addQuestions(reply: Record<string, unknown>): Promise<string> {
    const step = this.run.step({ kind: 'search', text: 'Took pasted questions for the Q&A log' });
    this.pasted ??= new PastedQuestions(this.question.pasted!, await this.questionsOfTheLog());
    const told = this.pasted.add(reply);
    Object.assign(step, { result: 'to be added when the answer is done', done: true });
    return `The questions you sent: ${told}`;
  }

  /** the questions taken from the paste, as the answer carries them; nothing when none were */
  private takenQuestions(): { questions?: string[] } {
    return this.pasted?.taken.length ? { questions: [...this.pasted.taken] } : {};
  }

  /** The deal's questions as the import would match a pasted text against them. */
  private async questionsOfTheLog() {
    const rows = await this.kit.questions(this.question.deals[0]);
    if (!rows) throw new UnreadQaLog();
    return rows.map((q) => ({ id: q.id, text: q.text ?? '', askedBy: q.askedBy ?? '', n: q.n ?? null }));
  }

  /** the tool used, or declined when the Q&A search alone is allowed (the declined call is counted by the loop) */
  private async usedTool(tool: string, reply: Record<string, unknown>): Promise<CallOutput> {
    const outsidePool = this.kit.gapSearch && (tool !== 'search' || reply.what !== 'qa');
    return outsidePool ? this.run.refuse('Use the Q&A search: set "what" to "qa".') : this.useTool(tool, reply);
  }

  /** the tool the main session asked for, used; what it found, for the next turn */
  private async useTool(tool: string, reply: Record<string, unknown>): Promise<CallOutput> {
    if (this.stopped) return NOT_STARTED_TOOL;
    if (tool === UNREADABLE_CALL) return this.run.refuse(unreadableCall(reply.called));
    if (tool === 'search') {
      const asked = String(reply.what ?? '').trim().toLowerCase().replace(/[^a-z]/g, '');
      const what = SEARCHES.find((w) => w === asked) ?? 'documents';
      const query = modelStrings(reply, 'query').join(' ');
      if (!query) return this.run.refuse('You asked for a search without a query: give "query".');
      return search(this.run, what, query, pageNumber(reply.page));
    }
    if (tool === 'read') {
      const named = listOf(reply.docs).map(String);
      return readAgentDocuments(this.run, named, this.limits.width, reply);
    }
    if (tool === 'folder') return this.readFolder(reply);
    if (tool === 'brief') return catchUp(this.run, pageNumber(reply.page));
    if (tool === 'add_questions' && this.question.pasted) return this.addQuestions(reply);
    if (tool === memoryToolSpec.name && this.memory) {
      return runMemoryCommand(this.memory, reply, '', this.memoryMode === 'view');
    }
    return this.run.refuse(unknownChatTool(tool, !!this.question.pasted, !!this.memory));
  }

  private readFolder(reply: Record<string, unknown>): Promise<string> | string {
    const said = modelStrings(reply, 'folder', 'path', 'name').join(' ');
    const lookFor = modelStrings(reply, 'lookFor', 'lookfor', 'query', 'focus').join(' ')
      || this.question.message;
    const agreed = reply.all === true || String(reply.all).toLowerCase() === 'true';
    if (!said) return this.run.refuse('You asked for a folder without naming it: give "folder".');
    return this.folders.read(said, lookFor, agreed);
  }

  private async unfinished(ending: AnswerEnding, notes: string): Promise<Result<Answered>> {
    if (this.kit.requireSearchAnswer) return notRead('The search ended without an answer.');
    const numbers = await this.run.questionNumbers([notes]);
    const result = this.finishAnswer({ text: '', sources: [], invalid: [] }, '', undefined, numbers, '', ending);
    if (result.ok && notes) result.value.notes = questionsForIds(notes, numbers);
    return result;
  }

  /** The main session's answer, with the citations that can be stood behind. */
  private async answered(reply: Record<string, unknown>, ending?: AnswerEnding): Promise<Result<Answered> | null> {
    const { kit, question, run } = this;
    // the questions it names by id are named by their numbers now before the answer is shown or kept (#1105)
    const notes = modelStrings(reply, 'notes').join(' ');
    const paragraphs = renderUnitParagraphs(readUnits(reply.text).units);
    const said = paragraphs.join('\n\n');
    if (!said.trim() && ending) return this.unfinished(ending, notes || run.notes);
    const numbers = await run.questionNumbers([said, draftedQuestion(reply.offer) ?? '']);
    const text = questionsForIds(paragraphs.join(PARAGRAPH_SEAM), numbers);
    if (!text) return notRead('The answer had no text.');
    const fit = () => kit.fit(text, reply.sources as Cited[], run.opened, { withDeal: question.withDeal });
    const fitted = await fit();
    const result = ending === 'ranOut' ? 'answered' : ending;
    const finish = async (accepted = fitted) => {
      for (const reason of accepted.missing ?? []) {
        run.steps.push({ kind: 'read', text: reason, result: 'Citation not accepted', done: true });
      }
      const text = accepted.text.replaceAll(PARAGRAPH_SEAM, '\n\n');
      return this.finishAnswer({ ...accepted, text }, said, reply.offer, numbers, notes, result);
    };
    const places = { paragraphs: prose(fitted.text.split(PARAGRAPH_SEAM)), sources: fitted.sources };
    const earlier = this.answerBeforeCorrection;
    if (earlier && !keepsPlaces(earlier.fitted, places)) return earlier.finish();
    if (!ending && !earlier && run.opened.length) {
      const problem = answerProblem(reply, 'text', fitted, kit.requireSearchAnswer);
      if (problem) {
        this.answerBeforeCorrection = { fitted: places, finish: async () => finish(await fit()) };
        if (notes) run.notes = notes;
        run.addToolResult('Correct the answer',
          `Put the whole answer right. ${problem}\nYour reply:\n${asData(JSON.stringify(reply))}`);
        return null;
      }
    }
    return finish();
  }

  // A refused correction leaves the first answer shown; a stateful service's thread id still carries the correction.
  private finishAnswer(
    fitted: FittedAnswer, said: string, offered: unknown,
    numbers: ReadonlyMap<string, number>, notes: string, ending: AnswerEnding = 'answered',
  ): Result<Answered> {
    const { kit, question, run } = this;
    if (notes) run.notes = notes;
    this.showCitedPlaces(fitted.sources);
    const read = { docs: run.touched.size, of: question.deals.reduce((sum, d) => sum + kit.records(d).length, 0) };
    const thread = this.conversation.thread();
    const summary = this.conversation.checkpoint();
    const research = { steps: run.steps.map((s) => ({ ...s })), ms: kit.now() - run.progress.t0, read };
    const offer = offered === undefined ? {} : { offer: offerOf(offered, numbers) };
    return ok({
      ending, text: chatTextWithOmissions(fitted.text, this.given, run.touched),
      sources: fitted.sources, read, research, named: idsOnTheirOwn(said),
      ...(thread ? { thread } : {}), ...(summary ? { summary } : {}), ...offer,
      ...this.takenQuestions(),
    });
  }

  /** an attached document's step shows the places the answer cites in it */
  private showCitedPlaces(sources: Source[]): void {
    for (const step of this.run.steps) {
      const doc = this.run.stepDoc.get(step);
      if (!doc) continue;
      // a source names its deal only when the conversation may span deals (kit.fit's `withDeal`)
      const places = sources
        .filter((s) => s.docId === doc.rec.docId && (!this.question.withDeal || s.dealId === doc.dealId))
        .map((s) => s.loc);
      if (places.length) step.result = [...new Set(places)].join(', ');
    }
  }
}

/** what the person is told when an answer failed */
function failure(error: unknown, gapSearch = false): Result<Answered> {
  const quota = quotaResult(error);
  if (quota) return quota;
  const cause = causeOf(error);
  if (error instanceof UnreadQaLog) return fail({ kind: 'failed', message: 'The Q&A log could not be read', cause });
  const code = codeOf(error);
  if (code === 'unreachable') {
    const stopped = isStopCut(error) ? { reason: 'stopped' as const } : {};
    return fail({ kind: 'unreachable', message: `${SERVICE} could not be reached.`, cause, ...stopped });
  }
  if (code === 'cutoff') return fail({ kind: 'failed', message: TOO_LONG_REPLY, cause });
  if (code === 'toolong') return fail({ kind: 'failed', message: TOO_LONG_ASK, cause });
  if (gapSearch) {
    return fail({ kind: 'failed', message: 'Questions could not be searched', cause });
  }
  return fail({ kind: 'failed', message: 'The documents could not be read', cause });
}
