
import { expected } from '../domain/errors';
import type { directWorkbookReader } from './modelDocuments';
import type { ReplySchema } from './replySchema';
/**
 * The model service, as much of it as this backend needs. This is the one thing to write against the real API:
 * six small calls. Everything else in src/backend runs on top of them and is tested against the stand-in below.
 *
 * The service parses the files it is given; this backend never reads inside a document.
 */
export type ModelUpload = { name: string; bytes: Uint8Array };

/**
 * The token counts a service returned for one call, as it returned them: `input` is every input token the call
 * was billed for, `cacheRead` and `cacheWrite` the parts of it a cache served or stored, and `output` the reply's.
 */
export interface TokenUse {
  input: number; output: number; cacheRead?: number; cacheWrite?: number;
  /** attempts of the call the connector repeated for want of an answer, with no counts (added to `unreported`) */
  unreported?: number;
}
/** Called by a connector, at most once per answer it receives, with what the service said the call used. */
export type ReportUse = (use: TokenUse) => void;

export interface ModelService {
  /** who is signed in. A failure here is not fatal: the PC's signed-in user is used instead. */
  whoami(): Promise<{ name: string }>;
  /**
   * The models on offer to a person, and which of them the backend uses when it is the one choosing: `fast` for the many
   * cheap sorting jobs, `standard` for answering, `thorough` only when the standard model's reply cannot be used.
   * `default` is the one preselected for a person.
   */
  models(): Promise<{ models: { id: string; name: string }[]; default: string; fast: string; standard: string; thorough: string }>;
  /**
   * `shared` is text that many calls repeat, sent first.
   * `cacheDocuments` opts in when several parts repeat the same files (#455).
   * Text in, text out. `files` are ids returned by upload(); the service reads those files itself.
   * Throw when the call fails; give the error `code: 'unreachable'` when the service could not be reached at all, so the
   * app shows that it is retrying rather than that one answer failed.
   * If the connector joins `shared` and `prompt`, report the resulting character count once for this call.
   */
  complete(
    input: {
      model: string;
      system?: string;
      prompt: string;
      /** Internal routing metadata, not part of a provider request. */
      operation?: 'advisor-report';
      /**
       * The JSON Schema the reply must follow. The connector sends it in its provider's own structured-output field
       * (docs/architecture.md) and sends nothing for a provider or model that has none; the prompt names the shape too.
       */
      schema?: ReplySchema;
      files?: string[];
      shared?: string;
      cacheDocuments?: boolean;
    },
    report?: ReportUse,
    recordPromptChars?: (chars: number) => void,
  ): Promise<string>;
  /**
   * Put a file in the service's store; returns the store's id for it. Resolve only when the file can be read by `complete`:
   * a store that indexes after upload has to be waited on here.
   */
  upload(file: ModelUpload): Promise<string>;
  /** Direct routes prepare bounded workbook text before attaching it. */
  prepareWorkbook?: ReturnType<typeof directWorkbookReader>;
  /**
   * Optional. The most tokens one reply from this model may hold, as far as the connector knows: the control file's
   * limits.outputTokens, or less where the service says the model allows less. The backend sizes its batches to fit.
   * A reply cut off at the limit throws with `code: 'cutoff'`, from `complete` and `converse` alike.
   */
  outputLimit?(model: string): number;
  /**
   * Optional. The most tokens one call to this model may send, documents included, as far as the connector knows: the
   * control file's limits.inputTokens, or less where the service says the model takes less. A call the service refuses
   * as too long throws with `code: 'toolong'`.
   */
  inputLimit?(model: string): number;
  /** the id the service calls a model by, where `model` may be a tier name (#411: notes name the id) */
  modelId?(model: string): string;
  /** The known bytes of text attachments inserted verbatim by the connector. */
  inlineTextBytes?(files: readonly string[]): number;
  /** take a file out of the store. Removing one that is already gone is not an error. */
  remove(fileId: string): Promise<void>;
  /** everything in this person's store right now, whoever put it there */
  list(): Promise<{ id: string; name: string }[]>;
  /**
   * Optional. Wait until the service has processed a file that was uploaded, by anyone, and so can be read. Throws if
   * the service could not read it or has not finished after the wait. Without it a listed file is taken as ready.
   */
  ready?(fileId: string): Promise<void>;
  /**
   * Optional. One turn of a conversation the service keeps, so that a follow-up is not sent from scratch (decisions:
   * Long conversations): North keeps it on its side; the Claude connector resends it from its prompt cache.
   * `conversation` names one to carry on; left out, a new one is started with `system`. Returns the reply, the
   * conversation's id, and how many tokens it now holds, when the service says. Throws with `code: 'gone'` when the
   * service no longer has that conversation. Without this method the chat sends its history as text.
   */
  converse?(input: ConverseInput, report?: ReportUse): Promise<Conversed>;
  /**
   * Optional. Set by a service that compacts a long conversation on its own side: a new conversation is then sent the
   * chat's earlier messages as `earlier`, and the service shortens them when they pass its threshold.
   */
  compaction?: 'server';
  /**
   * Optional. The app has finished with a conversation it began with `converse`: a service that keeps conversations in
   * this process drops it (a later turn on it is then `gone`); one that keeps them on its own side has nothing to do.
   * Releasing a conversation the service does not hold does nothing.
   */
  release?(conversation: string): void;
  /**
   * Optional. One small call that needs a sign-in and costs nothing (no model is run), so a key can be checked before it
   * is taken (decisions: "Intelligence sign-in"). Resolves when the service accepts the token; a refused token goes to
   * the token holder's `refused`, as on any call; no connection throws with `code: 'unreachable'`.
   */
  checkSignIn?(): Promise<void>;
}

type CompleteInput = Parameters<ModelService['complete']>[0];

/** Give services without prefix caching the same text in a single prompt. */
export function withJoinedShared<T extends CompleteInput>(input: T, recordPromptChars?: (chars: number) => void) {
  if (input.shared === undefined) return input;
  const { shared, ...rest } = input;
  const prompt = shared ? `${shared}\n\n${rest.prompt}` : rest.prompt;
  recordPromptChars?.(prompt.length);
  return { ...rest, prompt };
}

/**
 * One turn of a kept conversation. With `tools`, the model may call them. Tool choice is set by the adapter.
 * `results` answer the calls of the turn before, by id, ahead of `prompt`. A service or model
 * that cannot call tools throws, without `code: 'unreachable'` or `'gone'`, and the chat goes back to asking for tools
 * in the text.
 */
export interface ConverseInput {
  model: string;
  schema?: ReplySchema;
  system?: string;
  prompt: string;
  files?: string[];
  shared?: string;
  cacheDocuments?: boolean;
  conversation?: string;
  tools?: ToolSpec[];
  results?: ToolResult[];
  /** the chat's earlier messages, oldest first, for a conversation that starts here; left out in one carried on */
  earlier?: Earlier;
  /** the tokens at which a service that compacts on its own side shortens the conversation; sent with every request */
  compactAt?: number;
}
/** a chat's finished messages: the person's (`me`) and the model's (`ai`) */
export type Earlier = { role: 'me' | 'ai'; text: string; id?: string }[];
export interface ToolResult {
  id: string;
  text: string;
  /** the tool threw, told only to a service with a field for it (Claude's `is_error`) */
  failed?: boolean;
  /** the memory command returned an error */
  isError?: boolean;
}
/** a tool the model may call: its name, what it is for, and its arguments as a JSON schema */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  native?: { type: 'memory_20250818' };
}
/** what a turn of a kept conversation gives back; `calls`, the tools the model called, by id, with their arguments */
/** a tool the model called; `unreadable` is what was sent when its arguments could not be read (`args` is empty) */
export interface ToolCall {
  id: string; name: string; args: Record<string, unknown>; unreadable?: string;
  /** the arguments exactly as the model wrote them, resent as they were when the service takes the call back */
  raw?: string;
}
/** what answers a tool call that was given no result, as both tool APIs need every call answered */
export const NO_RESULT = 'No result.';

/** Function-tool protocols that accept only text need the error marker in the result itself. */
export function toolResultText(result: ToolResult): string {
  return result.isError && !result.text.startsWith('Error:') ? `Error: ${result.text}` : result.text;
}

/** The memory tool can be followed by an ordinary answer. */
export function hasMemoryTool(tools: ToolSpec[] | undefined): boolean {
  return tools?.some((tool) => tool.name === 'memory') ?? false;
}

export function hasUserMessage(input: ConverseInput): boolean {
  return !!input.prompt || !!input.files?.length || !input.results?.length;
}

export interface Conversed {
  text: string; conversation: string; tokens?: number; calls?: ToolCall[];
  /** the service summarized the conversation's earlier content during this turn: documents sent before are gone */
  compacted?: true;
}
/** the name the loop reads for a call whose arguments could not be read; the call's own name goes beside it */
export const UNREADABLE_CALL = 'unreadable-arguments';

/** what the stand-in says to the reports sweep when nothing answers it: no document is a report */
const NO_REPORTS = '{"reports": [], "unsure": []}';

/** A model service that lives in memory and answers from a script. For tests and for running the app with no service. */
export class StandInService implements ModelService {
  files = new Map<string, { name: string; bytes: Uint8Array }>();
  calls: CompleteInput[] = [];
  uploads = 0; removed: string[] = [];
  /** set to stand in for a service that reports whether a file is processed (service.ts `ready`) */
  ready?: (fileId: string) => Promise<void>;
  /** set to stand in for a service that reports its limits (limits.ts); left out, the control file's apply */
  outputLimit?: (model: string) => number; inputLimit?: (model: string) => number;
  /**
   * set to answer the third-party reports sweep's calls (reports.ts); left out, it finds no reports. They do not go to
   * `script`, so a test of something else is not asked them
   */
  reports?: (input: StandInInput) => string | Promise<string>;
  private n = 0;
  constructor(
    public script: (input: StandInInput) => string | Promise<string> = () => '',
    public who = 'adoe',
    public offered = {
      models: [
        { id: 'fast', name: 'Fast' },
        { id: 'standard', name: 'Standard' },
        { id: 'thorough', name: 'Thorough' },
      ],
      default: 'standard',
      fast: 'fast',
      standard: 'standard',
      thorough: 'thorough',
    },
    public capacity = Infinity,
  ) {}
  async whoami() { return { name: this.who }; }
  async models() { return this.offered; }
  /** set to make the stand-in report token counts for a call, as a connector reports what its service returned */
  usageOf?: (input: CompleteInput) => TokenUse;
  async complete(
    { conversation, ...input }: CompleteInput & { conversation?: string },
    report?: ReportUse,
    recordPromptChars?: (chars: number) => void,
  ) {
    this.calls.push(input);
    if (this.usageOf) report?.(this.usageOf(input));
    const files = (input.files ?? []).map((id) => { const f = this.files.get(id); if (!f) throw new Error(`no such file in the store: ${id}`); return { id, name: f.name, text: new TextDecoder().decode(f.bytes) }; });
    const { prompt } = withJoinedShared(input, recordPromptChars);
    const shown: StandInInput = { ...input, prompt, files, ...(conversation ? { conversation } : {}) };
    if (input.operation === 'advisor-report') return this.reports ? this.reports(shown) : NO_REPORTS;
    return this.script(shown);
  }
  async upload(file: ModelUpload) {
    if (this.files.size >= this.capacity) throw new Error('the store is full');
    const id = `file_${++this.n}`; this.files.set(id, file); this.uploads++; return id;
  }
  async remove(fileId: string) { if (this.files.delete(fileId)) this.removed.push(fileId); }
  async list() { return [...this.files.entries()].map(([id, f]) => ({ id, name: f.name })); }
  /** the conversations it keeps: their system as they started, and each turn's prompt and reply in order */
  conversations = new Map<string, { system?: string; said: string[] }>();
  /** how many conversations it has begun: a released one's number is not handed out again */
  conversationsBegun = 0;
  /** #2275: the conversation is dropped, so a later turn on it finds it gone */
  release(conversation: string): void {
    this.conversations.delete(conversation);
  }
  /** about how many tokens a conversation holds: a character is counted as a quarter of a token */
  tokensPerChar = 0.25;
  /** set to stand in for a service that compacts a long conversation on its own side */
  compaction?: 'server';
  /** set to say which `converse` call (counted from 1) the service compacted the conversation on */
  compactedOn?: (call: number) => boolean;
  private conversed = 0;
  /** set to make tool calls fail, as a service or model without them does; `noToolResults`, tool results, as North does */
  noTools = false; noToolResults = false;
  async converse(input: ConverseInput, report?: ReportUse): Promise<Conversed> {
    if (input.tools && this.noTools) throw Object.assign(new Error('this model does not call tools'), { status: 400 });
    if (input.results?.length && this.noToolResults) throw new Error('tool results are not taken');
    const { id, conversation } = this.standInConversation(input);
    const prompt = [...(input.results ?? []).map((r) => r.text), input.prompt].filter(Boolean).join('\n\n');
    const system = conversation.system ? { system: conversation.system } : {};
    // Keep the identity on this call while the host waits for its credential between converse and complete.
    const asked = {
      model: input.model, ...system, prompt, conversation: id, ...(input.files ? { files: input.files } : {}),
      ...(input.shared ? { shared: input.shared } : {}),
      ...(input.cacheDocuments ? { cacheDocuments: true } : {}),
      ...(input.earlier ? { earlier: input.earlier } : {}),
      ...(input.compactAt ? { compactAt: input.compactAt } : {}),
    };
    const text = await this.complete(asked, report);
    conversation.said.push(prompt, text);
    const tokens = Math.round([conversation.system ?? '', ...conversation.said].join('').length * this.tokensPerChar);
    // Stand-in scripts express tool calls in text.
    const called = input.tools ? callsOf(text, input.tools.map((t) => t.name)) : [];
    const calls = called.length ? { calls: called.map((call) => ({ id: `call_${++this.n}`, ...call })) } : {};
    const compacted = this.compactedOn?.(++this.conversed) ? { compacted: true as const } : {};
    return { text: called.length ? '' : text, conversation: id, tokens, ...calls, ...compacted };
  }

  private standInConversation(input: ConverseInput) {
    if (input.conversation) {
      const id = input.conversation;
      const conversation = this.conversations.get(id);
      if (!conversation) throw Object.assign(new Error(`no such conversation: ${id}`), { code: 'gone' });
      return { id, conversation };
    }
    const id = `conv_${++this.conversationsBegun}`;
    const conversation = { ...(input.system ? { system: input.system } : {}), said: [] as string[] };
    this.conversations.set(id, conversation);
    return { id, conversation };
  }
}

/** what the stand-in's script is asked */
interface StandInInput extends Omit<CompleteInput, 'files'> {
  /** the chat's earlier messages, when the conversation this call starts was sent them */
  earlier?: Earlier;
  compactAt?: number;
  files: { id: string; name: string; text: string }[];
  /** the kept conversation this call is a turn of, so a script can tell runs that go together apart */
  conversation?: string;
}

/**
 * a tool call as a service sent it: its arguments as an object or as JSON text. Text that is empty or blank, or none at
 * all, is a tool with no arguments; anything else that is not one JSON object cannot be read, and is said so.
 */
export function toolCall(id: string, name: string, raw: unknown): ToolCall {
  const none = raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim());
  if (none) return { id, name, args: {} };
  let given: unknown = raw;
  if (typeof raw === 'string') {
    try { given = JSON.parse(raw); } catch (error) { expected(error, SyntaxError); given = undefined; }
  }
  const readable = !!given && typeof given === 'object' && !Array.isArray(given);
  if (readable) return { id, name, args: given as Record<string, unknown> };
  return { id, name, args: {}, unreadable: typeof raw === 'string' ? raw : JSON.stringify(raw) };
}

/** a call as the loop reads it; one whose arguments could not be read says so, for the loop to tell the model */
export function replyOfCall(call: ToolCall): Record<string, unknown> {
  if (call.unreadable !== undefined) return { tool: UNREADABLE_CALL, called: call.name, arguments: call.unreadable };
  return call.name === 'answer' ? call.args : { ...call.args, tool: call.name };
}

/** a scripted reply read as tool calls, for the stand-ins: a JSON list of calls is several; none when it is not */
function callsOf(text: string, tools: string[]): { name: string; args: Record<string, unknown> }[] {
  let r: unknown; try { r = JSON.parse(text); } catch (error) { expected(error, SyntaxError); return []; }
  const called = (Array.isArray(r) ? r : [r]).map((one) => callOf(one, tools));
  return called.every((call) => call) ? called as { name: string; args: Record<string, unknown> }[] : [];
}

/** a scripted call: {"tool": "search", …} calls search, {"text": …} calls answer */
function callOf(r: unknown, tools: string[]): { name: string; args: Record<string, unknown> } | null {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const { tool, ...args } = r as Record<string, unknown>;
  const name = typeof tool === 'string' ? tool : 'text' in args ? 'answer' : '';
  return tools.includes(name) ? { name, args } : null;
}
