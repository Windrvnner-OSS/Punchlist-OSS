import { readAgentDocuments } from './agentWorkbookRead';
/**
 * The check agent: the chat agent's loop (agent.ts), turned to a batch of checklist items. A model works in turns with
 * `open_folder`, `find` and `read` (agentCheckTools.ts) and answers each item as satisfied (`ok`), a `finding` or a
 * `gap`, naming the places it stands on. The documents are never picked beforehand: nothing is searched before the
 * first turn. A run ends `answered`, `capped` when its last turn still asked for a tool, or `failed` when no usable
 * answer came; the caller (agentCheck.ts) turns each into what the person sees, and an item with no answer is never
 * dropped. A conversation is kept on the model service where it keeps one (agentTalk.ts), one run to a batch.
 */
import { isDocumentAccessFailure } from './documentAccess';
import { prepareSources, sourceKey, type Preparation } from './presentSources';
import { checklistRefusal, requireRunningChecklist } from './checklistRunState';
import { toolCall } from './agentLedger';
import { expected } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { keepsSourcePlaces } from '../domain/cite';
import { answerProblem } from './quoteCheck';
import { asData } from './documentData';
import type { Source } from '../domain/model';
import type { MemoryChange, Research } from '../ports';
import type { BetaLocalFilesystemMemoryTool } from '@anthropic-ai/sdk/tools/memory/node';
import { withMemoryDirectory } from './memoryDirectory';
import { memoryToolSpec, runMemoryCommand } from './memoryTool';
import { modelStrings, list as listOf } from './lenient';
import { withFewerChanges, type ChangeShare } from './limits';
import { control } from '../control';
import {
  agentLimits, codeOf, namedTool, type AgentKit, type AgentOptions, type AgentQuestion, type Cited, type Run, type Sent,
} from './agentKit';
import { AgentRun } from './agentRun';
import { sameDoc } from './agentBatches';
import { causeOf } from './aiFailure';
import { askTurn, KeptConversation, type Turn } from './agentTalk';
import { FAILED_TWICE, ToolFailures, unreadableCall } from './agentFailures';
import { UNREADABLE_CALL } from './service';
import { CHECK_KEYS, CHECK_NATIVE, CHECK_SHAPE, checkToolSpecs, findTool, inlineCheckTools, openFolderTool }
  from './agentCheckTools';
import { pageNumber } from './agentSearch';
import { unknownValuesReason, docsUnusable, sentAs } from './recordIds';
import { promptTail } from './agentPrompts';
import type { TreeKit } from './agentTreeKit';

/** a batch of checklist items: `items` are their ids, as `message` lists them */
export type CheckQuestion = AgentQuestion & { items: string[] };
type CheckResult = 'ok' | 'finding' | 'gap';
/** one item as the model answered it, its places already checked against the documents it was given */
interface CheckedItem {
  id: string; result: CheckResult; where: Source[]; need: string;
  /** each cited place's document and the party the model said it is about (party scoping, partyScope.ts) */
  labels?: { doc: string; about: unknown }[];
}
export interface Checked {
  outcome: 'answered' | 'capped' | 'failed';
  items: CheckedItem[];
  /** every find made, with how many documents answered it, and the closed folders that held some */
  trail: { q: string; n: number }[];
  closed: string[];
  /** documents the model asked to read that could not be put in the store just now */
  unread: string[];
  research: Research;
  /** the documents the model was given */
  docs: string[];
  /** why a run that `failed` did: what the service said, with its provider and model id */
  cause?: string;
  /** Original refusal for checklist placement, before it is projected to rows. */
  refusal?: Error;
  memory?: MemoryChange[];
  memoryNotes?: string[];
}
type CheckLimits = ReturnType<typeof agentLimits>;
type CheckOptions = Omit<AgentOptions, 'folderDocs'>;

/** the cause of a run whose replies could not be read, though the service answered */
const NO_USABLE_REPLY = 'The service answered, but no reply could be read as JSON after the retries';

const RESULTS: readonly string[] = ['ok', 'finding', 'gap'];

/** the check agent over a kit; `check` works one batch of items out */
export function checkAgent(kit: AgentKit, opts: CheckOptions = {}) {
  const limits: CheckLimits = agentLimits(opts);
  return {
    async check(question: CheckQuestion): Promise<Checked> {
      const progress: Run = { steps: [], t0: kit.now(), stopped: false, toolStop: new AbortController() };
      const loop = new CheckLoop(kit, question, progress, limits);
      const topics = question.memory ?? await kit.memoryTopics?.(question.deals[0]) ?? [];
      const { result, changes, notes } = await withMemoryDirectory(topics, (tool) => loop.work(tool));
      return {
        ...result,
        ...(changes.length ? { memory: changes } : {}),
        ...(notes.length ? { memoryNotes: notes } : {}),
      };
    },
  };
}

class CheckLoop {
  private readonly run: AgentRun;
  private readonly tree: TreeKit;
  private readonly conversation: KeptConversation;
  /** the documents the model was given whole: all it may cite */
  private readonly attached: Sent[] = [];
  /** the tool calls the tools declined: one declined twice ends the tools */
  private readonly failures = new ToolFailures();
  private readonly unread = new Set<string>();
  private memoryTool?: BetaLocalFilesystemMemoryTool;
  private turnNow: Turn | undefined;
  private itemsBeforeCorrection?: CheckedItem[];

  constructor(
    private readonly kit: AgentKit,
    private readonly question: CheckQuestion,
    progress: Run,
    private readonly limits: CheckLimits,
  ) {
    const { width, searchPage, compactAt } = limits;
    const limit = compactAt(question.model) * control.limits.charsPerToken;
    this.run = new AgentRun(kit, question, progress, { width, searchPage, chars: limit / 2, limit });
    const tree = this.run.treeFor(question.deals[0]);
    if (!tree) throw new Error('The check agent needs the deal\'s tree');
    this.tree = tree;
    this.run.readable = tree.records;
    this.run.held = () => this.held();
    this.conversation = new KeptConversation(this.run, compactAt);
  }

  private held(): number {
    if (!this.turnNow) return 0;
    const { charsPerToken } = control.limits;
    return this.kit.talk ? this.conversation.held(this.turnNow, charsPerToken) : this.turnNow.full(true).length;
  }

  async work(memoryTool: BetaLocalFilesystemMemoryTool): Promise<Checked> {
    this.memoryTool = memoryTool;
    try {
      for (let turnNumber = 1; turnNumber <= this.limits.turns; turnNumber++) {
        const done = await this.takeTurn(turnNumber);
        if (done) return done;
      }
      return this.ended('capped');
    } catch (e) {
      if (isDocumentAccessFailure(e)) throw e;
      const refusal = checklistRefusal();
      // A late outage is kept below. It cannot reschedule a share that already stopped on refusal.
      if (!refusal && codeOf(e) === 'unreachable' && !this.itemsBeforeCorrection) throw e;
      const done = this.afterFailedCorrection('failed', causeOf(e));
      if (refusal && refusal !== e) noted(e, 'in-flight checklist search');
      return refusal ? { ...done, refusal } : done;
    } finally {
      // #2275: a batch's conversation does not outlive the batch
      this.conversation.release();
    }
  }

  /** one turn: how the run ends, or null when it goes on to the next turn */
  private async takeTurn(turnNumber: number): Promise<Checked | null> {
    const reply = await withFewerChanges((share) => this.reply(turnNumber, share)).catch((error) => {
      this.run.discardPendingReads();
      throw error;
    });
    // why the last turn could not be read, when the service or the repair said (a failure keeps its reason)
    const why = this.conversation.unreadWhy;
    if (!reply) return this.afterFailedCorrection('failed', why ? causeOf(why) : NO_USABLE_REPLY);
    if (modelStrings(reply, 'notes').length) this.run.notes = modelStrings(reply, 'notes').join(' ');
    const tool = namedTool(reply);
    if (!tool) return this.answered(reply, this.isLast(turnNumber));
    if (this.itemsBeforeCorrection || this.isLast(turnNumber)) return this.afterFailedCorrection('capped');
    await this.usedTool(tool, reply);
    return null;
  }

  private afterFailedCorrection(outcome: 'failed' | 'capped', cause?: string): Checked {
    if (this.itemsBeforeCorrection) return this.ended('answered', this.itemsBeforeCorrection, cause);
    return this.ended(outcome, [], cause);
  }

  /** how the run ended, with what it did; the items it answered are `items` */
  private ended(outcome: Checked['outcome'], items: CheckedItem[] = [], cause?: string): Checked {
    const { run, kit } = this;
    const research = { steps: run.steps.map((s) => ({ ...s })), ms: kit.now() - run.progress.t0 };
    const docs = this.attached.map((s) => s.rec.docId);
    return {
      outcome, items, trail: [...run.finds], closed: [...run.closed], unread: [...this.unread], research, docs,
      ...(cause ? { cause } : {}),
    };
  }

  /** one turn's reply, the documents read so far attached as `share` leaves them */
  private async reply(turnNumber: number, share: ChangeShare): Promise<Record<string, unknown> | null> {
    requireRunningChecklist();
    const { kit, question, run } = this;
    const { files, preparation = prepareSources([]), listing, got, listedHandles } =
      await kit.send(run.whole, false, share, (doc) => run.retryRef(doc), question.model);
    run.noteListing(listing, listedHandles);
    if (got.length < run.whole.length) this.dropUnread(got);
    run.listRead(got);
    for (const doc of got) {
      if (!doc.workbook && !this.attached.includes(doc)) this.attached.push(doc);
    }
    const turn = this.turnOf(turnNumber, files, listing, preparation);
    this.turnNow = turn;
    const reply = await askTurn(kit, question, this.conversation, turn, got);
    for (const doc of run.opened) {
      if (doc.workbook && run.whole.some((sent) => sameDoc(sent, doc)) && !this.attached.includes(doc)) {
        this.attached.push(doc);
      }
    }
    run.noteUnavailable(preparation, got, got);
    for (const doc of got) {
      if (preparation.missing.has(sourceKey(doc.dealId, doc.rec.docId))) this.unread.add(doc.rec.docId);
    }
    return reply;
  }

  /** documents that could not be put in the store are told to the model, and kept: no item is called a gap for them */
  private dropUnread(got: Sent[]): void {
    const lost = this.run.whole.filter((doc) => !got.some((sent) => sameDoc(sent, doc)));
    for (const doc of lost) this.unread.add(doc.rec.docId);
    const names = lost.map((d) => this.run.retryPath(d)).join('; ');
    this.run.addToolResult(
      'Read unavailable files',
      `These could not be read just now, so nothing can be said from them: ${names}.`,
    );
  }

  private turnOf(turnNumber: number, files: string[], listing: string, preparation: Preparation): Turn {
    const { kit, limits } = this;
    const memory = !!this.memoryTool;
    const failed = this.failures.tripped ? ` ${FAILED_TWICE}` : '';
    const ending = this.isLast(turnNumber)
      ? `${failed} It is your last: answer now from what you have, with no tool. An item with no document is a gap.`
      : '';
    const turnLine = `This is turn ${turnNumber} of at most ${limits.turns}.${ending}`;
    const docLine = (s: Sent) => this.run.docLine(s);
    this.run.prepareTurn(preparation, docLine);
    return {
      full: () => this.prompt(listing, turnLine, docLine),
      files, preparation, listing, turnLine, docLine,
      system: `${inlineCheckTools(limits.width, !!kit.prepareWorkbook, memory)}\n\n${kit.rules}`,
      native: CHECK_NATIVE(memory),
      specs: checkToolSpecs(limits.width, !!kit.prepareWorkbook, memory),
      keys: CHECK_KEYS,
      shape: CHECK_SHAPE,
      // Memory command arguments are file data. They may include references from earlier runs.
      unusable: (text, reply) => memory && namedTool(reply) === memoryToolSpec.name ? false : this.unusable(text),
    };
  }

  /** a reply naming an item that is not in this batch, or an id or citation of a document it was not given */
  private unusable(text: string): string | false {
    const prepared = this.turnNow?.preparation;
    const listed = this.run.keptListedHandles(prepared);
    const pending = this.run.whole.filter((doc) => !this.attached.some((sent) => sameDoc(sent, doc)));
    const given = [...this.attached, ...pending];
    const named = docsUnusable(given, false, CHECK_KEYS, this.kit.where, this.question.items, [], listed);
    return named(this.run.textForIdCheck(text, CHECK_KEYS, prepared)) || this.namesStrangeItem(text);
  }

  private namesStrangeItem(text: string): string | false {
    const asked = answersIn(parsed(text)).map((a) => a.id);
    return unknownValuesReason(asked, this.question.items);
  }

  private prompt(listing: string, turnLine: string, docLine: (s: Sent) => string): string {
    const { question, run } = this;
    return [
      `${question.message}\n\n`,
      promptTail(run, {
        docLine, listing, showListing: run.whole.length > 0, research: run.ledger.numbered(), turnLine,
      }),
    ].join('');
  }

  /** whether this turn is the run's last: the turns are spent, or a call has failed twice */
  private isLast(turnNumber: number): boolean {
    return turnNumber === this.limits.turns || this.failures.tripped;
  }

  /** Record what the tool found and warn when a research call was declined for the second time. */
  private async usedTool(tool: string, reply: Record<string, unknown>): Promise<void> {
    const found = await this.useTool(tool, reply);
    const call = toolCall(tool, reply);
    if (typeof found !== 'string') {
      this.run.addToolResult(call, found.text, false, found.isError);
      return;
    }
    const declined = this.run.takeRefused();
    const text = declined && this.failures.refused(tool, reply) ? `${found}\n${FAILED_TWICE}` : found;
    this.run.addToolResult(call, text);
  }

  /** the tool the model asked for, used; what it found, for the next turn */
  private useTool(tool: string, reply: Record<string, unknown>) {
    const { run, tree, limits } = this;
    if (tool === memoryToolSpec.name && this.memoryTool) return runMemoryCommand(this.memoryTool, reply);
    if (tool === UNREADABLE_CALL) return run.refuse(unreadableCall(reply.called));
    if (tool === 'open_folder') {
      const path = modelStrings(reply, 'folder', 'path').join(' ');
      return openFolderTool(run, tree, path, pageNumber(reply.page));
    }
    if (tool === 'find') {
      const query = modelStrings(reply, 'query').join(' ');
      if (!query) return run.refuse('You asked to find without words: give "query".');
      return findTool(run, tree, query, pageNumber(reply.page));
    }
    if (tool === 'read') {
      const names = listOf(reply.docs).map(String);
      return readAgentDocuments(run, names, limits.width, reply, (doc) => this.unread.add(doc.rec.docId));
    }
    const tools = this.memoryTool ? '"open_folder", "find", "read" or "memory"' : '"open_folder", "find" or "read"';
    return run.refuse(`There is no tool:\n${asData(tool)}\nUse ${tools}, or answer.`);
  }

  /** the items as the model answered them: each in this batch once, its places kept only where a document stands */
  private async answered(reply: Record<string, unknown>, last: boolean): Promise<Checked | null> {
    const seen = new Set<string>();
    const items: CheckedItem[] = [];
    const problems: string[] = [];
    for (const given of answersIn(reply)) {
      if (seen.has(given.id) || !this.question.items.includes(given.id) || !RESULTS.includes(given.result)) continue;
      seen.add(given.id);
      const { sources: where, unplaced } = await this.kit.fit('', given.where as Cited[], this.attached);
      if (!last && !this.itemsBeforeCorrection) {
        const problem = answerProblem(null, 'body', { sources: where, unplaced, invalid: [] });
        if (problem) problems.push(`${given.id}: ${problem}`);
      }
      // only the citations that found their place count, as the standard model's check counts them
      const labels = given.where.flatMap((c, i) => {
        if (unplaced?.includes(i + 1)) return [];
        const sentDoc = sentAs((c as { doc?: unknown } | null)?.doc, this.attached, this.kit.where);
        return sentDoc ? [{ doc: sentDoc.rec.name, about: (c as { about?: unknown }).about }] : [];
      });
      items.push({ id: given.id, result: given.result as CheckResult, where, need: given.need, labels });
    }
    if (problems.length) {
      this.itemsBeforeCorrection = items;
      this.run.addToolResult(
        'Correct the answer',
        `Put the whole answer right. ${problems.join(' ')}\nYour reply:\n${asData(JSON.stringify(reply))}`,
      );
      return null;
    }
    return items.length ? this.ended('answered', mergeCorrection(this.itemsBeforeCorrection, items))
      : this.afterFailedCorrection('failed');
  }
}

/** A citation send-back can correct individual items. Keep earlier items whose places are lost. */
function mergeCorrection(before: CheckedItem[] | undefined, corrected: CheckedItem[]): CheckedItem[] {
  if (!before) return corrected;
  const byId = new Map(before.map((item) => [item.id, item]));
  for (const item of corrected) {
    const earlier = byId.get(item.id);
    if (!earlier || keepsSourcePlaces(earlier.where, item.where)) byId.set(item.id, item);
  }
  return [...byId.values()];
}

/** a reply's text as JSON; null when it is not */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    // a reply that is not JSON is read as having no answer in it, and the check asks again
    expected(error, SyntaxError);
    return null;
  }
}

/** the answers a reply holds: an item's id, its result, its places as given and what it says is missing */
function answersIn(reply: unknown): { id: string; result: string; where: unknown[]; need: string }[] {
  const given = (reply as { items?: unknown } | null)?.items;
  return listOf(given).flatMap((x) => {
    const item = x as { id?: unknown; result?: unknown; where?: unknown; need?: unknown } | null;
    if (!item || typeof item.id !== 'string') return [];
    const result = typeof item.result === 'string' ? item.result.trim().toLowerCase() : '';
    return [{ id: item.id, result, where: listOf(item.where), need: modelStrings(item, 'need').join(' ') }];
  });
}
