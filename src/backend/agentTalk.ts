/**
 * The conversation the model service keeps for a chat (agent.ts, `talk`; decisions: Long conversations): the
 * first turn of a new conversation is asked in full, and each later turn sends only what is new. It is compacted into
 * a new conversation, told the earlier chat, when it is full, gone or refused as too long; and it steps down to
 * a plainer way of calling tools when the model refuses one.
 */
import { chained } from '../domain/errors';
import { causeOf } from './aiFailure';
import { control } from '../control';
import { SOURCE_GONE, type Preparation } from './presentSources';
import type { ModelThread } from '../ports';
import { noted } from '../ports/errorNotes';
import { curable } from './retry';
import type { AgentRun } from './agentRun';
import { toolLoopRules } from './agentPrompts';
import { codeOf, type AgentKit, type AgentQuestion, type Sent, type TalkAsk, type Talked, type ToolMode, type Unusable }
  from './agentKit';
import { NO_RESULT, type Earlier, type ModelService, type ToolResult, type ToolSpec } from './service';
import { estimateTokens, RequestCount } from './agentBudget';
import type { Entry } from './agentLedger';
import { withDataRule } from './documentData';
import { compactResearch, type Checkpoint } from './agentCheckpoint';
import { answerHistory } from './fencedPrompts';
import { SUMMARY_LABEL, checkpointAt, splitEarlier, summarizeOlder, withCheckpoint } from './chatSummary';
import type { ChatSummary } from '../ports';

/**
 * The chat's earlier messages as prompt text, for a service that keeps conversations but does not compact them on its
 * own side; a service that does is sent them as messages instead (`KeptConversation.earlierFor`).
 */
export function earlierText(kit: Pick<AgentKit, 'serverCompaction'>, question: Pick<AgentQuestion, 'earlier'>): string {
  return kit.serverCompaction || !question.earlier?.length ? '' : answerHistory(question.earlier);
}

/**
 * The bytes of the chat's earlier messages the budget for a tool's results counts against `limit`: all of a short chat,
 * and of one that will be summarized (`KeptConversation.planEarlier`) only the share sent as written, since the
 * summary replaces the rest.
 */
export function earlierContextBytes(
  kit: Pick<AgentKit, 'serverCompaction'>, question: Pick<AgentQuestion, 'earlier' | 'summary'>, limit: number,
): number {
  const earlier = question.earlier && withCheckpoint(question.earlier, question.summary);
  const bytes = Buffer.byteLength(earlierText(kit, { earlier }));
  return bytes > limit ? Math.floor((limit * control.limits.chatKeepPercent) / 100) : bytes;
}

export function conversationTools(
  service: Partial<Pick<ModelService, 'converse' | 'release' | 'compaction'>>,
  talk: AgentKit['talk'], stepped: Map<string, ToolMode>, doubted: Set<string>,
  retries: AgentKit['retries'], configured?: ToolMode,
): Partial<AgentKit> {
  if (!service.converse) return {};
  return {
    talk,
    toolMode: (model) => stepped.get(model) ?? configured ?? control.models.toolCalls,
    // An uncertain refusal holds for the run only when it happens twice without tool results between them.
    steppedDown: (model, to, sure = true) => {
      const key = `${model}\n${to}`;
      if (sure || doubted.has(key)) stepped.set(model, to);
      else doubted.add(key);
    },
    retries,
    ...(service.compaction === 'server' ? { serverCompaction: true } : {}),
    ...(service.release ? { release: (id: string) => service.release!(id) } : {}),
  };
}

/** one turn of the main session, as the agent's loop puts it together */
export interface Turn {
  /**
   * the turn's whole prompt; `history`: with the conversation's earlier messages, for a new
   * conversation
   */
  full(history: boolean, research?: string): string;
  compact?: boolean;
  /** the documents attached to the main session, as the store has them, and as listed for its prompt */
  files: string[];
  preparation: Preparation;
  listing: string;
  /** the turn's number, and whether it is the last */
  turnLine: string;
  /** a document as listed to the main session, to be cited by its id */
  docLine(sent: Sent): string;
  /** the system prompt with the tools as JSON blocks, and what a reply must hold */
  system: string;
  /** the system prompt of a native turn, and the tools as the service's own function tools */
  native: string;
  specs: ToolSpec[];
  keys: string[];
  shape: string;
  /** a reply the answer cannot use however it reads: a failed reply, asked again (#1105) */
  unusable: Unusable;
}

/** a turn's message to the kept conversation */
type Message = {
  prompt: string; results?: ToolResult[]; files: string[]; earlier?: Earlier; compactAt?: number;
};

/** the texts of ledger entries, one after another */
const textOf = (entries: readonly Entry[]): string => entries.map(({ text }) => text).join('\n\n');

export function messageTokens(message: Message): number {
  return estimateTokens(message.prompt)
    + (message.earlier?.length ? estimateTokens(answerHistory(message.earlier)) : 0)
    + (message.results?.reduce((total, result) => total + estimateTokens(result.text), 0) ?? 0);
}

function systemTokens(system: string): number {
  return estimateTokens(withDataRule({ prompt: '', system }).system);
}

/**
 * One turn put to the model, the way every agent loop asks it: in the kept conversation where the service keeps one,
 * else asked afresh, in full.
 */
export async function askTurn(
  kit: AgentKit, question: AgentQuestion, conversation: KeptConversation, turn: Turn, got: Sent[],
): Promise<Record<string, unknown> | null> {
  const reply = await askModelTurn(kit, question, conversation, turn);
  conversation.finishRead(reply ? got : null, turn.preparation);
  return reply;
}

async function askModelTurn(
  kit: AgentKit, question: AgentQuestion, conversation: KeptConversation, turn: Turn,
): Promise<Record<string, unknown> | null> {
  conversation.unreadWhy = undefined;
  if (kit.talk) return conversation.ask(turn);
  await conversation.fit(turn, turn.system);
  const why: { error?: Error } = {};
  const ask = {
    kind: 'answer', model: question.model, system: turn.system, files: turn.files,
    preparation: turn.preparation, unusable: turn.unusable, why,
  };
  const send = () => kit.askJson({ ...ask, prompt: turn.full(true) }, turn.keys, turn.shape);
  const reply = await send().catch(async (error: unknown) => {
    if (!turn.compact || codeOf(error) !== 'toolong') throw error;
    await conversation.refused(turn, turn.system, error);
    return send();
  });
  conversation.unreadWhy = reply ? undefined : why.error;
  return reply;
}

export class KeptConversation {
  /** the service's conversation: carried on unless it is full or the person changed model */
  private id: string | undefined;
  /** why the last turn asked afresh gave no reply, when the model's reply was refused or not JSON */
  unreadWhy: Error | undefined;
  /** how many tokens the conversation holds */
  private readonly count: RequestCount;
  /** how much of the run's results the conversation has been told; -1 before its first turn in this run */
  private told = -1;
  /** the documents actually listed in this model context */
  private readonly listed = new Set<Sent>();
  /** Sources excluded when building the current provider conversation. */
  private alreadyMissing = new Set<string>();
  /** the documents attached to it last, by deal and docId */
  private attached = '';
  /** how tools are called; it steps down when the model refuses */
  private mode: ToolMode;
  /** the model's tool calls still to be answered: the last answer's, at first */
  private calls: string[];
  /** the chat's earlier messages as they are sent, once planned: older ones summarized when the chat is too long */
  private planned: Earlier | undefined;
  /** the summary made in this run, to be kept with the answer */
  private made: ChatSummary | undefined;

  constructor(
    private readonly run: AgentRun,
    private readonly compactAt: (model: string) => number,
  ) {
    const { kit, question } = run;
    const { thread } = question;
    this.mode = kit.talk ? kit.toolMode?.(question.model) ?? 'inline' : 'inline';
    // a conversation stays in the way of calling tools it began in; one begun in another way is finished with
    const was = kit.talk && thread?.model === question.model && (thread.mode ?? this.mode) === this.mode
      ? thread : undefined;
    this.id = was && was.tokens < this.releaseAt(question.model) ? was.id : undefined;
    // #2275: a saved conversation this question does not carry on is finished with
    if (thread && thread.id !== this.id) kit.release?.(thread.id);
    this.count = new RequestCount(this.id ? was!.tokens : 0);
    this.calls = this.id && was?.calls ? [...was.calls] : [];
  }

  /**
   * how many characters the model holds once `turn` is sent again: in a kept conversation, the tokens it holds
   * (`charsPerToken` characters each) and what is new since; in a new one, the whole prompt (#480)
   */
  held(turn: Turn, charsPerToken: number): number {
    const kept = this.id && this.count.next(0) < this.releaseAt(this.run.question.model);
    if (!kept) return (systemTokens(turn.system) + this.messageTokens(this.message(turn, true, ''))) * charsPerToken;
    const now = JSON.stringify(turn.files);
    return this.count.next(this.messageTokens(this.message(turn, false, now))) * charsPerToken;
  }

  /** the bytes of the chat's earlier messages a tool's results are budgeted against: what is sent once planned */
  earlierBytes(limit: number): number {
    const { kit, question } = this.run;
    return this.planned
      ? Buffer.byteLength(earlierText(kit, { earlier: this.planned }))
      : earlierContextBytes(kit, question, limit);
  }

  /** the chat's earlier messages as the model is sent them (`planEarlier` has run once a conversation is new) */
  earlierNow(): Earlier | undefined {
    return this.planned ?? this.stored();
  }

  /** the chat with the checkpoint an earlier answer kept in place of the messages it covers */
  private stored(): Earlier | undefined {
    const { earlier, summary } = this.run.question;
    return earlier && withCheckpoint(earlier, summary);
  }

  /** the summary to keep with this answer: one made now, else the kept one while its message is still in the chat */
  checkpoint(): ChatSummary | undefined {
    const { earlier, summary } = this.run.question;
    if (this.made) return this.made;
    return summary && earlier && checkpointAt(earlier, summary) >= 0 ? summary : undefined;
  }

  /** the earlier messages as prompt text, for a service that does not compact on its own side */
  earlierPrompt(): string {
    return earlierText(this.run.kit, { earlier: this.earlierNow() });
  }

  /**
   * A chat too long to send is cut to a summary of its older messages (fast model) and its recent share as written,
   * once per run; the full chat stays saved. A service that compacts on its own side is sent the whole chat unless it
   * would not fit the input at all.
   */
  async planEarlier(turn: Turn, system: string): Promise<void> {
    const { kit, question } = this.run;
    // re-checked on every request, as Open WebUI splits on every request: a later read may leave the chat less room
    const base = this.planned ?? this.stored();
    if (!base?.length) return;
    // the chat shares the request with the instructions, the question and the documents, so it gets what they leave
    const size = estimateTokens(answerHistory(base));
    const others = this.fixedTokens(turn, system) - size;
    // a service that compacts itself is sent the chat whole until it passes the share (the recorded cutoff) or the
    // request would not fit the input; any other route keeps the chat within its own compaction threshold
    const room = kit.serverCompaction
      ? Math.min((this.inputLimit * control.limits.compactShare) / 100, this.inputLimit - others)
      : this.compactAt(question.model) - others;
    const fits = (entries: Earlier) => estimateTokens(answerHistory(entries)) <= room;
    let current = base;
    let text: string | undefined;
    // Open WebUI folds the summary into the next one when the share it keeps still does not fit; here, in one go
    while (!fits(current)) {
      // a lone summary that still does not fit is summarized again, for as long as that makes it shorter
      const lone = text !== undefined && current.length === 1;
      const before = text?.length ?? 0;
      const split = splitEarlier(current, control.limits.chatKeepPercent);
      // when only the summary would be folded, or nothing, the share kept as written is what does not fit: fold all
      const all = lone || split.older.length <= (text ? 1 : 0);
      const older = all ? current : split.older;
      const recent = all ? [] : split.recent;
      const folded = await summarizeOlder(kit, older);
      if (lone && folded.length >= before) break;
      text = folded;
      current = [{ role: 'ai', text: `${SUMMARY_LABEL}\n${text}` }, ...recent];
    }
    this.planned = current;
    // the checkpoint is the first message kept as written, or the question when the whole earlier chat is summarized
    const upTo = current[1]?.id ?? question.asked;
    if (text && upTo) this.made = { text, upTo };
  }

  /** one turn in the kept conversation: in full when it is new (or this question is), else only what is new since */
  async ask(turn: Turn, tried = 0, reason = '', shortened = false): Promise<Record<string, unknown> | null> {
    const { kit, question } = this.run;
    const system = this.mode !== 'inline' ? `${turn.native}\n\n${toolLoopRules(kit.rules)}` : turn.system;
    if (turn.compact) await this.fit(turn, system);
    else if (this.id && this.count.next(0) >= this.releaseAt(question.model)) this.release();
    if (!this.id) await this.planEarlier(turn, system);
    const fresh = !this.id;
    const now = JSON.stringify(turn.files);
    const message = this.message(turn, fresh, now);
    const input = this.talkAsk(turn, message, fresh ? { system } : { conversation: this.id }, tried, reason);
    try {
      const talked = await kit.talk!(input, turn.keys, turn.shape);
      this.recordReply(talked, message, fresh, now, system, turn.preparation);
      return talked.reply;
    } catch (e) {
      if (turn.compact && codeOf(e) === 'toolong' && (!fresh || !shortened)) {
        await this.refused(turn, system, e);
        return this.ask(turn, tried, reason, shortened || fresh);
      }
      if (turn.compact && codeOf(e) === 'toolong') throw e;
      return this.afterFailure(e, turn, fresh, !!message.results, tried);
    }
  }

  private recordReply(
    talked: Talked, message: Message, fresh: boolean, now: string, system: string, preparation: Preparation,
  ): void {
    this.id = talked.conversation;
    const estimate = this.messageTokens(message) + (talked.extraTokens ?? 0) + (fresh ? systemTokens(system) : 0);
    this.count.record(estimate, talked.tokens);
    this.told = this.run.ledger.entries.length;
    // a conversation the service has compacted no longer holds the documents sent before: they go again
    if (fresh || talked.compacted) this.listed.clear();
    this.attached = talked.compacted ? '' : now;
    this.alreadyMissing = new Set(preparation.missing.keys());
    this.calls = talked.calls ?? [];
    this.unreadWhy = talked.reply ? undefined : talked.unread;
  }

  private messageTokens(message: Message): number {
    const inline = this.run.kit.inlineTextBytes?.(message.files) ?? 0;
    return messageTokens(message) + Math.ceil(inline / control.limits.charsPerToken);
  }

  private fixedTokens(turn: Turn, system: string): number {
    const fixed = { ...turn, full: () => turn.full(true, '') };
    return systemTokens(system) + this.messageTokens(this.message(fixed, true, ''));
  }

  /**
   * the size at which the app ends a kept conversation: a service that compacts on its own side is asked to compact
   * at `compactAt` and keeps the conversation until the input limit, so it gets the request that makes it compact
   */
  private releaseAt(model: string): number {
    return this.run.kit.serverCompaction ? this.inputLimit : this.compactAt(model);
  }

  private get inputLimit(): number {
    const { kit, question } = this.run;
    return kit.inputLimit?.(question.model) ?? control.limits.inputTokens;
  }

  private applyCheckpoint(checkpoint: Checkpoint, previous?: Checkpoint): void {
    const { ledger } = this.run;
    ledger.checkpoint = checkpoint;
    for (const entry of ledger.entries.slice(previous?.covers ?? 0, checkpoint.covers)) {
      if (!entry.pinned) entry.rerun();
    }
  }

  async refused(turn: Turn, system: string, error: unknown): Promise<void> {
    const fresh = !this.id;
    this.release();
    const fixed = this.fixedTokens(turn, system);
    const entries = this.run.ledger.entries;
    if (entries.length - (this.run.ledger.checkpoint?.covers ?? 0) > 1) {
      noted(error, 'compacting a refused chat request');
      try {
        const previous = this.run.ledger.checkpoint;
        const budget = Math.min(this.compactAt(this.run.question.model), this.inputLimit);
        const checkpoint = await compactResearch(this.run, budget, fixed, this.inputLimit, 'half');
        this.applyCheckpoint(checkpoint, previous);
      } catch (compactionError) {
        noted(compactionError, 'shortening a refused chat request');
        throw chained(`Could not shorten the refused request: ${causeOf(compactionError)}`, error);
      }
    } else if (fresh) {
      throw error;
    } else {
      noted(error, 'retrying a refused kept request in a fresh conversation');
    }
  }

  async fit(turn: Turn, system: string): Promise<void> {
    if (!turn.compact) return;
    const { question, ledger } = this.run;
    const inputLimit = this.inputLimit;
    const trigger = Math.min(this.releaseAt(question.model), inputLimit);
    const now = JSON.stringify(turn.files);
    if (this.id && this.count.next(this.messageTokens(this.message(turn, false, now))) < trigger) return;
    this.release();
    await this.planEarlier(turn, system);
    const freshSize = () => systemTokens(system) + this.messageTokens(this.message(turn, true, now));
    const fresh = freshSize();
    if (fresh < trigger) return;
    const fixed = this.fixedTokens(turn, system);
    if (fixed > inputLimit) {
      const limit = inputLimit.toLocaleString('en-US');
      throw new Error(`The fixed request exceeds the input limit of ${limit} tokens for ${question.model}.`);
    }
    if ((ledger.checkpoint?.covers ?? 0) < ledger.entries.length - 1) {
      await this.compactTo(freshSize, trigger, fixed);
    }
    if (freshSize() > inputLimit) {
      throw new Error(`The request cannot fit within the input limit for ${question.model}.`);
    }
  }

  private async compactTo(size: () => number, target: number, fixed: number): Promise<void> {
    const { ledger } = this.run;
    const previous = ledger.checkpoint;
    const original = size();
    let checkpoint = await compactResearch(this.run, target, fixed, this.inputLimit);
    try {
      ledger.checkpoint = checkpoint;
      const firstSize = size();
      if (firstSize >= target && checkpoint.covers < ledger.entries.length - 1) {
        ledger.checkpoint = await compactResearch(this.run, target, fixed, this.inputLimit, 'all');
        if (size() < firstSize) checkpoint = ledger.checkpoint;
        else ledger.checkpoint = checkpoint;
      }
      if (size() >= original && original <= this.inputLimit) return;
    } finally {
      ledger.checkpoint = previous;
    }
    this.applyCheckpoint(checkpoint, previous);
  }

  /** what one turn asks of the model service: the message, the tools and results it carries, and its try and reason */
  private talkAsk(
    turn: Turn, message: Message, where: { system: string } | { conversation: string | undefined }, tried: number,
    reason: string,
  ): TalkAsk {
    return {
      kind: 'answer',
      model: this.run.question.model,
      ...where,
      prompt: message.prompt,
      files: message.files,
      preparation: turn.preparation,
      ...(this.mode !== 'inline' ? { tools: turn.specs } : {}),
      ...(message.results ? { results: message.results } : {}),
      ...(message.earlier ? { earlier: message.earlier } : {}),
      ...(message.compactAt ? { compactAt: message.compactAt } : {}),
      alreadyMissing: this.alreadyMissing,
      ...(tried ? { tried } : {}),
      ...(reason ? { reason } : {}),
      unusable: turn.unusable,
    };
  }

  finishRead(got: Sent[] | null, preparation: Preparation): void {
    if (!got) {
      this.run.discardPendingReads();
      return;
    }
    this.run.confirmRead(got, preparation);
    if (this.id) for (const doc of this.run.shown()) this.listed.add(doc);
  }

  /** the conversation as the answer leaves it, for the next question to carry on; none where the service keeps none */
  thread(): ModelThread | undefined {
    if (!this.id) return undefined;
    const { opened, gone, question } = this.run;
    const listedHandles = this.run.keptListedHandles();
    const kept = opened.map((doc) => ({
      dealId: doc.dealId, docId: doc.rec.docId, listed: !this.run.quiet.has(doc),
      ...(doc.workbook?.shown && { shown: doc.workbook.shown }),
      ...(doc.workbook?.whole && { wholeWorkbook: true as const }),
    }));
    return {
      id: this.id,
      model: question.model,
      mode: this.mode,
      tokens: this.count.next(0),
      opened: [...kept, ...gone],
      questions: [...this.run.questionsShown],
      ...(listedHandles ? { listedHandles } : {}),
      ...(this.calls.length > 0 ? { calls: [...this.calls] } : {}),
    };
  }

  /** a new conversation on a service that compacts on its own side is sent the earlier chat as messages */
  private earlierFor(fresh: boolean): Pick<Message, 'earlier' | 'compactAt'> {
    const { kit, question } = this.run;
    if (!kit.serverCompaction) return {};
    // every request asks the service to compact; only a new conversation is sent the earlier chat
    const earlier = this.earlierNow();
    return { ...(fresh && earlier?.length ? { earlier } : {}), compactAt: this.compactAt(question.model) };
  }

  /**
   * What the turn sends: in full in a new conversation (or on this question's first turn), else what the last tool
   * found and what is new; natively, what the last tool found is that call's result. The conversation keeps what was
   * attached to it: a document goes again only in a new conversation or a new read.
   */
  private message(turn: Turn, fresh: boolean, now: string): Message {
    const entries = this.told < 0 ? [] : this.run.ledger.entries.slice(this.told);
    const asResult = this.mode === 'native' && !fresh && this.calls.length > 0;
    const given = asResult ? this.results(entries) : undefined;
    const results = given?.results;
    const body = this.messageBody(turn, fresh, now, asResult ? given?.rest : textOf(entries));
    const documents = fresh || now !== this.attached ? turn.files : [];
    return { prompt: body, files: documents, ...(results ? { results } : {}), ...this.earlierFor(fresh) };
  }

  private messageBody(turn: Turn, fresh: boolean, now: string, found?: string): string {
    if (fresh) return turn.full(true);
    if (this.told < 0) return turn.full(false);
    const rest = this.newSince(turn, now);
    return found === undefined ? rest : `${found}\n\n${rest}`;
  }

  /**
   * the results of the model's tool calls: each call id gets the text of its own entry (`callAt`); the first id with
   * none, such as an answer sent back for correction, gets the entries that belong to no call; those go in the message
   * when every id has its own
   */
  private results(entries: readonly Entry[]): { results: ToolResult[]; rest: string | undefined } {
    if (this.told < 0) {
      const results = this.calls.map((id) => ({ id, text: 'The answer was shown to the person.' }));
      return { results, rest: undefined };
    }
    const entryAt = (at: number) => entries.find((entry) => entry.callAt === at);
    const own = (at: number) => entryAt(at)?.text;
    const loose = textOf(entries.filter((entry) => entry.callAt === undefined));
    const lacking = this.calls.findIndex((_id, at) => own(at) === undefined);
    const lackingText = loose || NO_RESULT;
    const results = this.calls.map((id, at) => ({
      id, text: own(at) ?? (at === lacking ? lackingText : NO_RESULT), ...(entryAt(at)?.failed ? { failed: true } : {}),
    }));
    return { results, rest: lacking < 0 && loose ? loose : undefined };
  }

  /** what is new since the last turn besides what the last tool found: documents opened and attached, and the turn */
  private newSince(turn: Turn, now: string): string {
    const newDocs = this.run.shown().filter((doc) => !this.listed.has(doc));
    const opensSince = newDocs.length
      ? `Documents opened since (cite them by id):\n${newDocs.map(turn.docLine).join('\n')}\n\n`
      : '';
    const attaching = turn.listing && (!now || now !== this.attached)
      ? `${now ? this.run.readHeading() : ''}${turn.listing}\n\n` : '';
    return `${opensSince}${attaching}${turn.turnLine}`;
  }

  /** a turn that failed: asked again the way the failure calls for, or thrown on */
  private async afterFailure(error: unknown, turn: Turn, fresh: boolean, hadResults: boolean, tried: number) {
    const { kit, question } = this.run;
    const code = codeOf(error);
    if (code === SOURCE_GONE) {
      this.alreadyMissing = new Set(turn.preparation.missing.keys());
      if ((error as { allGone?: boolean }).allGone) {
        this.release();
        this.unreadWhy = error as Error;
        return null;
      }
      this.release();
      return this.ask(turn, tried);
    }
    // tool results failed: the JSON block in the reply, in a new conversation. A 500 may be a passing error rather
    // than a refusal, so it moves this answer to the reply text, and the model for the run only when it comes again
    // before the model has taken tool results
    if (code === 'tools' && hadResults) {
      const sure = [400, 422].includes((error as { status?: number })?.status as number);
      this.mode = 'inline';
      kit.steppedDown?.(question.model, this.mode, sure);
      this.release();
      return this.ask(turn, tried + 1);   // the turn's try in the conversation
    }
    if (code === 'tools' && this.mode !== 'inline') {
      // tool calls refused: the JSON block, in a new conversation
      this.mode = 'inline';
      kit.steppedDown?.(question.model, this.mode);
      this.release();
      return this.ask(turn, tried);
    }
    if (!fresh && curable(error) && tried < (kit.retries?.() ?? 0)) {
      // a passing failure inside the conversation (decisions: Retries): the service may already hold the failed turn,
      // so it is asked again as a new conversation, in full, as when the service has lost one; that one is retried as
      // any call is, counting the tries made here, and only while the retry policy has retries (none when set to 0)
      this.release();
      return this.ask(turn, tried + 1, (error as { reason?: string } | null)?.reason);
    }
    if ((code !== 'gone' && code !== 'toolong') || fresh) throw error;
    // no longer kept, or grown past what one call may send: compacted into a new one
    this.release();
    return this.ask(turn, tried);
  }

  /** the run has finished with the conversation: the service may drop it, and the next turn starts a new one */
  release(): void {
    const finished = this.id;
    this.id = undefined;
    if (finished) this.run.kit.release?.(finished);
    this.count.reset();
    this.calls = [];
  }
}
