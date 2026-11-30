/**
 * The earlier-responses agent: when a response is drafted, a model on the fast tier looks through the deal's Q&A log
 * with its own queries (the chat agent's search of it, agentSearch.ts) and names the questions whose responses already
 * answer the one being drafted. Same shape as the check agent (agentCheckLoop.ts): turns, a kept conversation where
 * the service keeps one (agentTalk.ts), and no documents. The caller (ai.ts) gives it only the questions a draft may
 * reuse, so a question it names is one it was shown in a search of this run; any other id is a failed reply, asked
 * again. A run ends `answered`, `capped` when its last turn still asked for a tool, or `failed` when no usable answer
 * came.
 */
import type { Research } from '../ports';
import { control } from '../control';
import { isObject, strings, list as listOf, readJson } from './lenient';
import { codeOf, type AgentKit, type AgentQuestion, type Run } from './agentKit';
import { AgentRun } from './agentRun';
import { askTurn, KeptConversation, type Turn } from './agentTalk';
import { pageNumber, search } from './agentSearch';
import { questionIdsIn } from './qaRow';
import { EARLIER_KEYS, EARLIER_NATIVE, EARLIER_SHAPE, earlierToolSpecs, inlineEarlierTools }
  from './agentEarlierTools';

export interface FoundEarlier {
  outcome: 'answered' | 'capped' | 'failed';
  /** the ids of the questions it named, each once, in the order it named them, all shown to it in a search */
  ids: string[];
  research: Research;
}
type EarlierLimits = { turns: number; searchPage: number; compactAt: (model: string) => number };
export type EarlierOptions = Partial<Omit<EarlierLimits, 'compactAt'>>
  & { compactAt?: number | EarlierLimits['compactAt'] };

/** the earlier-responses agent over a kit; `find` looks for the responses to one question */
export function earlierAgent(kit: AgentKit, opts: EarlierOptions = {}) {
  const limits: EarlierLimits = {
    turns: Math.max(1, opts.turns ?? 25),
    searchPage: Math.max(1, opts.searchPage ?? 25),
    compactAt: (model) => (typeof opts.compactAt === 'function' ? opts.compactAt(model) : opts.compactAt ?? 125_000),
  };
  return {
    find(question: AgentQuestion): Promise<FoundEarlier> {
      const progress: Run = { steps: [], t0: kit.now(), stopped: false };
      return new EarlierLoop(kit, question, progress, limits).work();
    },
  };
}

class EarlierLoop {
  private readonly run: AgentRun;
  private readonly conversation: KeptConversation;
  private turnNow: Turn | undefined;

  constructor(
    private readonly kit: AgentKit,
    private readonly question: AgentQuestion,
    progress: Run,
    private readonly limits: EarlierLimits,
  ) {
    const limit = limits.compactAt(question.model) * control.limits.charsPerToken;
    const pages = { width: 1, searchPage: limits.searchPage, chars: limit / 2, limit };
    this.run = new AgentRun(kit, question, progress, pages);
    this.run.held = () => this.held();
    this.conversation = new KeptConversation(this.run, limits.compactAt);
  }

  private held(): number {
    if (!this.turnNow) return 0;
    if (!this.kit.talk) return this.turnNow.full(true).length;
    return this.conversation.held(this.turnNow, control.limits.charsPerToken);
  }

  async work(): Promise<FoundEarlier> {
    try {
      for (let turnNumber = 1; turnNumber <= this.limits.turns; turnNumber++) {
        const turn = this.turnOf(turnNumber);
        this.turnNow = turn;
        const reply = await askTurn(this.kit, this.question, this.conversation, turn);
        if (!reply) return this.ended('failed');
        if (strings(reply.notes).length) this.run.notes = strings(reply.notes).join(' ');
        const tool = toolOf(reply);
        if (!tool) return this.ended('answered', this.named(reply));
        if (turnNumber === this.limits.turns) return this.ended('capped');
        this.run.done.push(await this.useTool(tool, reply));
      }
      return this.ended('capped');
    } catch (e) {
      if (codeOf(e) === 'unreachable') throw e;
      return this.ended('failed');
    }
  }

  private ended(outcome: FoundEarlier['outcome'], ids: string[] = []): FoundEarlier {
    const { run, kit } = this;
    return { outcome, ids, research: { steps: run.steps.map((s) => ({ ...s })), ms: kit.now() - run.progress.t0 } };
  }

  /** the question ids the model has been shown: the heads of the rows its searches found */
  private shown(): Set<string> {
    const heads = this.run.done.join('\n').split('\n').filter((line) => line.startsWith('q_'));
    return new Set(heads.flatMap((line) => questionIdsIn(line).slice(0, 1)));
  }

  /** the ids a reply names, each once, in its order */
  private idsIn(reply: unknown): string[] {
    const named = (reply as { earlier?: unknown } | null)?.earlier;
    return [...new Set(listOf(named).map((id) => String(id).trim()))];
  }

  private named(reply: Record<string, unknown>): string[] {
    const shown = this.shown();
    return this.idsIn(reply).filter((id) => shown.has(id));
  }

  /**
   * an answer given before any search, or naming a question it was not shown in one, is a failed reply, asked again
   * (#1105): a draft is never made without the Q&A log having been searched
   */
  private unusable(text: string): boolean {
    const reply = replyIn(text);
    if (!reply || toolOf(reply)) return false;
    const shown = this.shown();
    return this.run.searched.size === 0 || this.idsIn(reply).some((id) => !shown.has(id));
  }

  private turnOf(turnNumber: number): Turn {
    const { kit, limits, run } = this;
    const ending = turnNumber === limits.turns ? ' It is your last: answer now from what you have, with no tool.' : '';
    const turnLine = `This is turn ${turnNumber} of at most ${limits.turns}.${ending}`;
    const done = run.done.map((x, i) => `${i + 1}. ${x}`).join('\n\n');
    const full = () => [
      `${this.question.message}\n\n`,
      done ? `What you have done so far:\n${done}` : '',
      run.notes ? `\n\nYour notes so far: ${run.notes}` : '',
      `\n\n${turnLine}`,
    ].join('');
    return {
      full, files: [], listing: '', turnLine, docLine: () => '',
      system: `${inlineEarlierTools}\n\n${kit.rules}`,
      native: EARLIER_NATIVE,
      specs: earlierToolSpecs,
      keys: EARLIER_KEYS,
      shape: EARLIER_SHAPE,
      unusable: (text) => this.unusable(text),
    };
  }

  /** the tool the model asked for, used; what it found, for the next turn */
  private async useTool(tool: string, reply: Record<string, unknown>): Promise<string> {
    if (tool !== 'search') return `There is no tool "${tool}": use "search", or answer.`;
    const query = strings(reply.query).join(' ');
    if (!query) return 'You asked to search without words: give "query".';
    return search(this.run, 'qa', query, pageNumber(reply.page));
  }
}

/** the tool a reply asks for; none when it answers, as `{"tool": "answer", …}` does too */
function toolOf(reply: Record<string, unknown>): string {
  const tool = typeof reply.tool === 'string' ? reply.tool.trim().toLowerCase() : '';
  return tool === 'answer' ? '' : tool;
}

/**
 * A reply's text as the reply it gives: the tool calls of a turn that called its tools natively (the first, as
 * `{"tool": name, …args}`, and "answer" as its args), else the JSON block in the text, with any words around it, read
 * as the loop reads it.
 */
function replyIn(text: string): Record<string, unknown> | null {
  try {
    const calls: unknown = JSON.parse(text);
    const call = Array.isArray(calls) ? (calls[0] as { name?: unknown; args?: unknown } | undefined) : undefined;
    if (typeof call?.name === 'string') {
      const args = isObject(call.args) ? call.args : {};
      return call.name === 'answer' ? args : { ...args, tool: call.name };
    }
  } catch {
    // not JSON as a whole: the text may have words around its JSON block
  }
  return readJson(text, EARLIER_KEYS);
}
