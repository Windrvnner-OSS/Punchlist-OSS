import { prepareSources, type Preparation } from './presentSources';
/**
 * The chat agent (decisions page, Conversations). A conversation's answer is worked out in turns by the
 * model the person chose (the main session), which has four tools:
 *   - search: what (documents, findings, Q&A or all), a query and a page. A document page is the next batch of
 *     the ranking, which a helper on the fast model reads and returns passages from. Findings and Q&A use
 *     keyword scoring and return up to `searchPage` records a page, each whole, with no model call (agentSearch.ts).
 *   - read: documents named by id or path, at most eight in one call, attached to the main session's next turn.
 *   - folder: a folder named as the person says it, and what to look for. The documents in it are put in the
 *     order to read them (ai.ts: by keyword score and then by path, with each family kept together), and the
 *     fast model reads them a batch at a time (`width` documents, the per-call cap), a few batches at once, most
 *     important first, each batch a step of its own. The whole folder is read, never part of it. A
 *     folder of more than `folderDocs` documents is not started until the person has said to: the main session is told
 *     to ask them, once, saying how many documents there are, and reads it with "all" once they agree (agentFolder.ts).
 *   - brief: each deal's catch-up, the deal brief on its open findings (ai.ts dealBrief), for "catch me up on the deal"
 *     (agentSearch.ts).
 * An attached document is not put into the prompt in full: the model service searches inside it for what the turn asks
 * (North reads attached files through its own search: My files and the chat API's file_ids). So attaching
 * a document again on each turn costs no tokens for its text, and a long document is no dearer than a short one.
 * A tool is called natively where the service allows it (below), and otherwise asked for in the reply as a small JSON
 * block, the answer being a JSON block of its own (agentPrompts.ts). The main session can search and read as often as
 * it needs, up to `turns` (about 25), and is then asked to answer with what it has. One search run makes at most about
 * eight calls (a pick and a read, and one more of each when the helper says what is still missing, plus a repair
 * each), under the 15 a search run may make.
 *
 * In interactive chat, the main model uses the conversation to decide whether to search and what to look for.
 * The person's attachments and a finding's own documents are attached from the first turn.
 *
 * The person can stop an answer while it is worked on (`stop`): no new batch of a folder read and no new
 * tool is started, and the main session is asked at once to answer from what it has found so far.
 *
 * What the agent did is kept as steps (`Research`), which the catalog returns while it works (`progress`) and which go
 * back with the answer. A citation is kept only if it names a document a model was given in this conversation (by the
 * search helper or attached) and a page that document has: the same rule as every other answer.
 *
 * Where the model service keeps conversations (`talk`), a chat is one conversation there (decisions: Long
 * conversations): the first turn of a new conversation is asked in full, and each later turn sends only what is
 * new (the results of the last tool, documents opened or attached since, the turn count), so what was said before is
 * not sent again. The conversation goes back with the answer (`thread`), with the documents it opened, so the next
 * question carries it on and may cite them by their ids. When it holds `compactAt` tokens (125k, or less for a model
 * that takes less), or the service no longer has it or refuses it as too long, or the person changed model, it is
 * compacted: the whole conversation so far is put in the service's store as a transcript file, a new conversation
 * starts with that file attached and the turn asked in full, and the transcript of the last compaction is deleted.
 * Without `talk`, every turn is asked afresh with the conversation's last messages as text (agentTalk.ts).
 *
 * In a kept conversation the tools are called one of three ways (`toolMode`, the control file's models.toolCalls):
 *   - inline: asked for as the JSON block in the reply;
 *   - hybrid: search, read and answer are the service's own function tools, and a tool's result goes back in the next
 *     user message, since some services reject a role:tool result; on North, its own tools named
 *     in north.hostedTools go with them, so that the attached files are still read;
 *   - native: tool calls, and each result sent back as the result of its call.
 * A reply in text is read as the JSON block in every mode. A model that refuses tool results steps down from native to
 * hybrid, in the same conversation; one that refuses tool calls steps down to inline, in a new conversation. ai.ts
 * keeps the step for the rest of the app's run; a refusal of tool results that could be a passing error (a 500) only
 * once it comes twice with no tool results taken between.
 */
import { answerProblem } from './quoteCheck';
import { asData } from './documentData';
import { ok, fail, type Result } from '../domain/result';
import { causeOf, notRead, quotaFailure } from './aiFailure';
import { isStopCut } from './stopCut';
import type { ModelThread, Research } from '../ports';
import type { Source } from '../domain/model';
import type { DocRecord } from './documents';
import { strings, prose, list as listOf } from './lenient';
import { TOO_LONG_ASK, TOO_LONG_REPLY, withFewerChanges, type ChangeShare } from './limits';
import { control, SERVICE } from '../control';
import { keepsPlaces, type Fitted } from '../domain/cite';
import { codeOf, type AgentKit, type AgentOptions, type AgentQuestion } from './agentKit';
import type { Cited, DealDoc, FittedAnswer, Run, Sent } from './agentKit';
import { AgentRun, UnreadQaLog } from './agentRun';
import { catchUp, pageNumber, search, type What } from './agentSearch';
import { FolderMemory, FolderReader } from './agentFolder';
import { askTurn, KeptConversation, type Turn } from './agentTalk';
import { FAILED_TWICE, ToolFailures, unreadableCall } from './agentFailures';
import { UNREADABLE_CALL } from './service';
import { inlineTools, nativeTools, toolSpecs } from './agentPrompts';
import { questionIdsIn, questionsForIds } from './qaRow';
import { PastedQuestions } from '../domain/pastedQuestions';
import { docsUnusable } from './recordIds';

export type { AgentKit, Cited, Sent, ToolMode } from './agentKit';

type Answered = {
  text: string;
  sources: Source[];
  read: { docs: number; of: number };
  research: Research;
  thread?: ModelThread;
  /** the action the model offers under its answer, as it gave it: the app checks it (app/answerOffer.ts) */
  offer?: unknown;
  /** the question ids that stand on a line of their own in the answer's text, in order, as the model wrote them */
  named: string[];
  /** the questions the model took from what the person pasted (domain/pastedQuestions.ts) */
  questions?: string[];
};
/** the agent's limits, its options with their defaults */
type Limits = {
  turns: number;
  width: number;
  folderDocs: number;
  searchPage: number;
  compactAt: (model: string) => number;
};

const SEARCHES: readonly What[] = ['documents', 'findings', 'qa', 'all'];
const REPLY_SHAPE = '{"tool": …} or {"text": "…", "sources": […], "offer": {…}}';
/** the fields a turn's reply is read for */
const REPLY_KEYS = ['tool', 'text'];

export function chatAgent(kit: AgentKit, opts: AgentOptions = {}) {
  const limits: Limits = {
    turns: Math.max(1, opts.turns ?? control.limits.chatTurns),
    width: Math.max(1, opts.width ?? control.limits.docsPerCall),
    folderDocs: Math.max(1, opts.folderDocs ?? control.limits.folderDocs),
    searchPage: Math.max(1, opts.searchPage ?? control.limits.searchPage),
    compactAt: (model) => (typeof opts.compactAt === 'function'
      ? opts.compactAt(model) : opts.compactAt ?? control.limits.compactAt),
  };
  /**
   * the steps of answers being worked on now, by run id, for the catalog to read; dropped when the answer is
   * given
   */
  const running = new Map<string, Run>();
  /** what the folder reads of earlier answers had read, and the large folders they asked the person about */
  const folders = new FolderMemory();

  async function answer(question: AgentQuestion): Promise<Result<Answered>> {
    const progress: Run = { steps: [], t0: kit.now(), stopped: false };
    if (question.runId) running.set(question.runId, progress);
    try {
      return await new Answering(kit, question, progress, limits, folders).work();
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

  constructor(
    private readonly kit: AgentKit,
    private readonly question: AgentQuestion,
    progress: Run,
    private readonly limits: Limits,
    folderMemory: FolderMemory,
  ) {
    const { width, searchPage } = limits;
    const limit = limits.compactAt(question.model) * control.limits.charsPerToken;
    // a page of findings or questions is half of it, the same each time it is asked for (domain/page.ts `pageOfList`)
    this.run = new AgentRun(kit, question, progress, { width, searchPage, chars: limit / 2, limit });
    // what a tool result may add depends on what the model holds: a kept conversation's tokens count too (#480)
    this.run.held = () => this.held();
    this.folders = new FolderReader(this.run, folderMemory, limits);
    this.conversation = new KeptConversation(this.run, limits.compactAt);
  }

  /** how many characters the model holds once the turn is sent again: none before the first turn (#480) */
  private held(): number {
    if (!this.turnNow) return 0;
    if (!this.kit.talk) return this.turnNow.full(true).length;
    return this.conversation.held(this.turnNow, control.limits.charsPerToken);
  }

  private answerBeforeCorrection?: { fitted: Fitted; finish: () => Promise<Result<Answered>> };

  /** whether the person has stopped the answer: read afresh each time, since they can stop it at any moment */
  private get stopped(): boolean {
    return this.run.progress.stopped;
  }

  async work(): Promise<Result<Answered>> {
    try {
      this.attachGivenDocuments();
      for (let turnNumber = 1; turnNumber <= this.limits.turns; turnNumber++) {
        const answered = await this.turn(turnNumber);
        if (answered) return answered;
      }
      return notRead('The conversation ended without an answer.');      // not reached: the last turn always ends above
    } catch (e) {
      return this.answerBeforeCorrection?.finish() ?? failure(e, this.kit.gapSearch);
    }
  }

  /** Attach the person's files and a finding's own documents for the first turn. */
  private attachGivenDocuments(): void {
    const { kit, question, run } = this;
    const must: DealDoc[] = question.deals.flatMap((dealId) => (question.must[dealId] ?? [])
      .map((docId) => kit.records(dealId).find((r) => r.docId === docId))
      .filter((r): r is DocRecord => !!r)
      .map((rec) => ({ dealId, rec })));
    if (must.length) run.addToolResult(run.readDocs(must, this.limits.width));
  }

  /** one turn of the main session: the answer when it gives one, else null once its tool has been used */
  private async turn(turnNumber: number): Promise<Result<Answered> | null> {
    const { run } = this;
    // stopped by the person: answered now, from what was found
    const last = turnNumber === this.limits.turns || this.stopped || this.failures.tripped;
    if (this.stopped && !run.steps.some((x) => x.kind === 'stop')) {
      run.steps.push({ kind: 'stop', text: 'Stopped', result: 'answered from what was found', done: true });
    }
    // a turn refused as too long lists fewer tracked changes, while it lists any (#1381)
    const reply = await withFewerChanges((share) => this.reply(turnNumber, last, share));
    if (!reply) {
      return this.answerBeforeCorrection?.finish() ?? notRead(this.unreadCause());
    }
    const tool = typeof reply.tool === 'string' ? reply.tool.trim().toLowerCase() : '';
    if (this.answerBeforeCorrection && (tool || !prose(reply.text).join('').trim())) {
      return this.answerBeforeCorrection.finish();
    }
    if (!tool || last) return this.answered(reply, last);
    if (strings(reply.notes).length) run.notes = strings(reply.notes).join(' ');
    run.addToolResult(await this.usedTool(tool, reply));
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
      await kit.send(selected, run.spansDeals, share, (doc) => run.retryPath(doc), question.model).catch((error) => {
        run.discardPendingReads();
        throw error;
      });
    run.noteListing(listing, listedHandles);
    // a document that cannot be opened on this PC was not read
    run.confirmRead(got);
    const turn = this.turnOf(turnNumber, last, files, listing, preparation);
    this.turnNow = turn;
    const reply = await askTurn(kit, question, this.conversation, turn);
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
    const adding = !!this.question.pasted;
    const docLine = (s: Sent) => this.run.docLine(s);
    this.run.prepareTurn(preparation, docLine);
    const ending = this.stopped
      ? ' The person stopped the research: answer now from what you have, with no tool, and say what was not looked at.'
      : this.failures.tripped
        ? ` ${FAILED_TWICE} Answer now from what you have, with no tool, and say what was not looked at.`
      : last ? ' It is your last: answer now from what you have, with no tool.' : '';
    const turnLine = `This is turn ${turnNumber} of at most ${this.limits.turns}.${ending}`;
    return {
      full: (history) => this.prompt(history, listing, turnLine, docLine),
      files, preparation,
      listing,
      turnLine,
      docLine,
      system: `${inlineTools(this.limits.width, adding)}\n\n${kit.rules}`,
      native: nativeTools(adding),
      specs: toolSpecs(this.limits.width, adding),
      keys: REPLY_KEYS,
      shape: REPLY_SHAPE,
      unusable: (text) => this.namesUngiven(text),
    };
  }

  /**
   * The reason a reply that names an id the conversation did not show the model gives for asking again (#1105, #1162,
   * #1665), or false: a document or question id it was not shown, or a citation of a document it did not open.
   * One it opened that is gone since counts as opened: `fit` drops its citation.
   */
  private namesUngiven(text: string): string | false {
    const { kit, run } = this;
    const check = docsUnusable(
      run.opened, run.spansDeals, REPLY_KEYS, kit.where, [...run.questionsShown], run.gone, run.keptListedHandles(),
    );
    return check(run.textForIdCheck(text, REPLY_KEYS));
  }

  /** the turn's whole prompt; `history`: with the conversation's last messages and its transcript */
  private prompt(history: boolean, listing: string, turnLine: string, docLine: (s: Sent) => string): string {
    const { question, run } = this;
    const transcript = this.conversation.transcript;
    const shown = run.shown();
    // the turn's steps are numbered only to list them; nothing is mapped back by number (#1162)
    const doneSoFar = run.done.map((x, i) => `${i + 1}. ${x}`).join('\n\n');
    return [
      question.about ? `${question.about}\n` : '',
      history && question.history ? `Earlier in this conversation:\n${question.history}\n\n` : '',
      history && transcript
        ? 'The whole conversation so far is in the attached transcript: search it when the question refers to '
          + 'something said earlier.\n\n'
        : '',
      `Question: ${question.message}\n\n`,
      shown.length ? `Documents opened so far (cite them by id):\n${shown.map(docLine).join('\n')}\n\n` : '',
      run.whole.length ? `Given to you whole with this message:\n${listing}\n\n` : '',
      doneSoFar ? `What you have done so far:\n${doneSoFar}` : '',
      run.notes ? `\n\nYour notes so far:\n${asData(run.notes)}` : '',
      `\n\n${turnLine}`,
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

  /** the tool used, and a note to the model when its call was declined for the second time */
  private async usedTool(tool: string, reply: Record<string, unknown>): Promise<string> {
    const outsidePool = this.kit.gapSearch && (tool !== 'search' || reply.what !== 'qa');
    const found = outsidePool ? this.run.refuse('Use the Q&A search: set "what" to "qa".')
      : await this.useTool(tool, reply);
    const declined = this.run.takeRefused();
    return declined && this.failures.refused(tool, reply) ? `${found}\n${FAILED_TWICE}` : found;
  }

  /** the tool the main session asked for, used; what it found, for the next turn */
  private async useTool(tool: string, reply: Record<string, unknown>): Promise<string> {
    if (this.stopped) return 'The person stopped the research before this tool was used.';
    if (tool === UNREADABLE_CALL) return this.run.refuse(unreadableCall(reply.called));
    if (tool === 'search') {
      const asked = String(reply.what ?? '').trim().toLowerCase().replace(/[^a-z]/g, '');
      const what = SEARCHES.find((w) => w === asked) ?? 'documents';
      const query = strings(reply.query).join(' ');
      if (!query) return this.run.refuse('You asked for a search without a query: give "query".');
      return search(this.run, what, query, pageNumber(reply.page));
    }
    if (tool === 'read') {
      const named = listOf(reply.docs).map(String);
      return this.run.read(named, this.limits.width);
    }
    if (tool === 'folder') {
      const said = strings(reply.folder ?? reply.path ?? reply.name).join(' ');
      const lookFor = strings(reply.lookFor ?? reply.lookfor ?? reply.query ?? reply.focus).join(' ')
        || this.question.message;
      const agreed = reply.all === true || String(reply.all).toLowerCase() === 'true';
      if (!said) return this.run.refuse('You asked for a folder without naming it: give "folder".');
      return this.folders.read(said, lookFor, agreed);
    }
    if (tool === 'brief') return catchUp(this.run);
    if (tool === 'add_questions' && this.question.pasted) return this.addQuestions(reply);
    const names = ['search', 'read', 'folder', 'brief', ...(this.question.pasted ? ['add_questions'] : [])]
      .map((name) => `"${name}"`);
    return this.run.refuse(
      `There is no tool:\n${asData(tool)}\nUse ${names.slice(0, -1).join(', ')} or ${names.at(-1)}, or answer.`);
  }

  /** the main session's answer, with the citations that can be stood behind; on the last turn, its notes if no text */
  private async answered(reply: Record<string, unknown>, last: boolean): Promise<Result<Answered> | null> {
    const { kit, question, run } = this;
    // the questions it names by id are named by their numbers now before the answer is shown or kept (#1105)
    const notes = strings(reply.notes).join(' ');
    const said = prose(reply.text).join('\n\n') || (last ? notes || run.notes : '');
    const numbers = await run.questionNumbers([said, draftedQuestion(reply.offer) ?? '']);
    const text = questionsForIds(said, numbers);
    if (!text) return notRead('The answer had no text.');
    const fit = () => kit.fit(text, reply.sources as Cited[], run.opened, question.withDeal);
    const fitted = await fit();
    const finish = async (accepted = fitted) => {
      for (const reason of accepted.missing ?? []) {
        run.steps.push({ kind: 'read', text: reason, result: 'Citation not accepted', done: true });
      }
      return this.finishAnswer(accepted, said, reply.offer, numbers, notes);
    };
    const places = { paragraphs: prose(fitted.text.split(/\n\s*\n/)), sources: fitted.sources };
    const earlier = this.answerBeforeCorrection;
    if (earlier && !keepsPlaces(earlier.fitted, places)) return earlier.finish();
    if (!last && !earlier && run.opened.length) {
      const problem = await answerProblem(fitted.text, fitted.sources, fitted.unplaced);
      if (problem) {
        this.answerBeforeCorrection = { fitted: places, finish: async () => finish(await fit()) };
        if (notes) run.notes = notes;
        run.addToolResult(`Put the whole answer right. ${problem}\nYour reply:\n${asData(JSON.stringify(reply))}`);
        return null;
      }
    }
    return finish();
  }

  // A refused correction leaves the first answer shown; a stateful service's thread id still carries the correction.
  private finishAnswer(
    fitted: FittedAnswer, said: string, offered: unknown,
    numbers: ReadonlyMap<string, number>, notes: string,
  ): Result<Answered> {
    const { kit, question, run } = this;
    if (notes) run.notes = notes;
    this.showCitedPlaces(fitted.sources);
    const read = { docs: run.touched.size, of: question.deals.reduce((sum, d) => sum + kit.records(d).length, 0) };
    const thread = this.conversation.thread();
    const research = { steps: run.steps.map((s) => ({ ...s })), ms: kit.now() - run.progress.t0, read };
    const offer = offered === undefined ? {} : { offer: offerOf(offered, numbers) };
    return ok({
      text: fitted.text, sources: fitted.sources, read, research, named: idsOnTheirOwn(said),
      ...(thread ? { thread } : {}), ...offer,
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

/** the question ids a text gives on a line of their own (each is the whole line), in order */
const idsOnTheirOwn = (text: string): string[] => text.split('\n')
  .map((line) => line.trim())
  .filter((line) => questionIdsIn(line)[0] === line);

/** the question an offer drafts for the log, if it drafts one */
function draftedQuestion(offer: unknown): string | undefined {
  const drafted = (offer as { question?: unknown } | null | undefined)?.question;
  return typeof drafted === 'string' ? drafted : undefined;
}

/** the offer as the model gave it, with the questions a drafted question names by id put back as `numbers` (#1105) */
function offerOf(offer: unknown, numbers: ReadonlyMap<string, number>): unknown {
  const drafted = draftedQuestion(offer);
  if (drafted === undefined) return offer;
  return { ...(offer as object), question: questionsForIds(drafted, numbers) };
}

/** what the person is told when an answer failed */
function failure(error: unknown, gapSearch = false): Result<Answered> {
  const cause = causeOf(error);
  if (error instanceof UnreadQaLog) return fail({ kind: 'failed', message: 'The Q&A log could not be read', cause });
  const code = codeOf(error);
  const quota = quotaFailure(error);
  if (quota) return fail({ ...quota, cause });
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
