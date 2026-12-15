/**
 * The model service on North (Cohere): the six calls of ModelService (src/backend/service.ts) on North's REST API,
 * as North's published API reference describes it. Nothing above this file depends on which service is used.
 *
 * - Every call goes to `<address>/api/...` with the person's token as `Authorization: Bearer` (the reference's
 *   overview). The token comes from a SignInToken (src/backend/signInToken.ts): a call waits while nobody is signed in,
 *   and a 401 drops the token, asks for a sign-in and tries the call again with the next token.
 * - whoami: GET /v1/users/me, the email. models: GET /v2/models (paged);
 *   the three tiers are North's names for them from the control file (models.fast and so on).
 * - complete: POST /v1/chat with `stream: false`, the model's name, the system and user messages, and the documents as
 *   `file_ids` (the files "the model can reference"). No agent and no tools are named: the reference's Chat page says
 *   of `tools` "If None, use agent tools"; a new conversation is sent with `visibility: "hidden"` (background use).
 *   One-off calls never name a conversation; `chat` below carries one on, for the conversations that keep theirs.
 *   The chat agent's turns may name function tools (`tools`, `tool_choice: REQUIRED`): the calls come back as the
 *   assistant message's `tool_calls`, and their results go back on the next turn as `tool` messages, by `tool_call_id`
 *   (native).
 * - upload: POST /v1/files (multipart), then GET /v1/files/{id} until its status is "processed", since a file that is
 *   still being processed cannot be read. North takes file names in the Latin alphabet only (the My files page:
 *   "File name encoding is only supported for file names using the Latin alphabet"), so only letters of other
 *   alphabets are replaced; the document id at the front stays and the app keeps the original.
 *   Spreadsheets go as files with their original bytes. XLSB is converted to XLSX before upload (#1797).
 * - remove: DELETE /v1/files/{id}; one already gone is not an error. list: GET /v1/files, every page.
 *
 * Connection drops on reads, deletes and new inference requests are retried. File creation and turns continuing
 * a kept conversation only retry a connection that never opened. An exhausted drop budget or a request that
 * takes longer than `timeoutMs` is `code: 'unreachable'`. A retryable status is retried after the wait North asks for
 * (Retry-After, or details.retry_after_seconds), with backoff, then counts as unreachable. North's explicit retry
 * hints are also honored except on permission refusals. An error not retried keeps North's message and error code.
 */
import {
  toolCall, withJoinedShared, type ConverseInput, type Conversed, type ModelService, type ReportUse,
} from './service';
import { callSignal, type SignInToken } from './signInToken';
import { SERVICE, control } from '../control';
import { isKind, expected, withoutSecrets } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { conversationMissing, dropOneOffConversation, type ConversationCalls } from './northConversations';
import { classify, ModelError } from './modelError';
import { cutOff, limitsOf } from './limits';
import {
  confirmFileDeletion, credentialRefused, permissionDenied, readDiagnosticText, readJsonBody, readTextUntilAborted,
  refusedCredential,
  requestAborted,
  RETRY_AFTER_MAX_MS, retryAfterMs, retryDelayMs, retryDroppedRequest, retryFirstMs, retrying,
  unreachableError, unreadBody,
} from './requestRetry';
import { reportBusyResponse } from './modelGate';
import { cutIfStopped } from './stopped';
import { retryWaitFor } from './sleep';
import type { Converter } from './convert';
import { withinFileLimit, withStagedModelDocument } from './modelDocuments';

interface NorthOptions {
  /** the North instance, like https://north.example.com (control: models.address) */
  address: string;
  token: SignInToken;
  /** North's names for the three tiers (control: models.fast, standard, thorough) */
  models: { fast: string; standard: string; thorough: string };
  /** North's own tools (`north_tool`) sent with the chat agent's function tools (control: north.hostedTools) */
  hostedTools?: string[];
  /** the Chat request's `thinking` (ReasoningOptions in North's OpenAPI): the mode and the thinking token budget */
  thinking?: { type?: 'enabled' | 'disabled'; tokenBudget?: number };
  /** LibreOffice, for converting XLSB to XLSX */
  convert?: Converter;
  /** for tests: stands in for the network */
  fetch?: typeof fetch;
  /** for tests: how the connector waits between tries */
  sleep?: (ms: number) => Promise<void>;
  /** how often an upload is looked at while North processes it, and for how long at most */
  pollMs?: number; processMs?: number;
  /** total attempts on a busy response (408, 429, 5xx) before it counts as unreachable */
  busyTries?: number;
  /** times a call whose connection dropped is tried again before it counts as unreachable; 2 unless set */
  dropTries?: number;
  /** how long one request may take, reply included, before it counts as unreachable (control: timings.modelCall); 10 minutes unless set */
  timeoutMs?: number;
}

/** an error from North: its HTTP status, North's error code and whether North said to retry */
class NorthError extends ModelError {
  declare readonly status: number;
  declare readonly retryable: boolean;

  constructor(message: string, status: number, readonly northCode: string, retryable: boolean, after?: number) {
    super(message, message, { status, providerCode: northCode, retryable, retryAfterMs: after });
  }
}

const unreachable = (cause: unknown) => unreachableError(`${SERVICE} could not be reached`, cause);

/** the name sent to North: letters outside the Latin alphabet become an underscore, as "My files" requires; nothing else */
export const latinName = (name: string) => name.replace(/(?!\p{Script=Latin})\p{L}/gu, '_');

type NorthFile = { name: string; bytes: Uint8Array };

/** North's supported spreadsheet formats omit XLSB (#1797). */
async function northSpreadsheet(file: NorthFile, convert?: Converter): Promise<NorthFile> {
  const xlsb = /\.xlsb$/i;
  if (!xlsb.test(file.name)) return file;
  if (!convert?.previewWorkbook) throw new Error(`Cannot upload ${file.name} without an XLSB to XLSX converter`);
  const bytes = await withStagedModelDocument(file, convert.previewWorkbook.bind(convert));
  return { name: file.name.replace(xlsb, '.xlsx'), bytes };
}

/** The body of one Chat request, including the optional reply schema and strict tool definitions. */
function chatBody(
  input: Pick<ConverseInput, 'files' | 'conversation' | 'schema'>,
  parts: {
    model: string; maxTokens: number; messages: unknown[]; tools?: unknown[]; thinking: NorthOptions['thinking'];
  },
) {
  return {
    stream: false, model: parts.model, max_tokens: parts.maxTokens, messages: parts.messages,
    ...(input.files?.length ? { file_ids: input.files } : {}),
    // the reference: `visibility: "hidden"` is for background interactions, kept out of the person's chat history
    ...(input.conversation ? { conversation: { id: input.conversation } } : { visibility: 'hidden' }),
    ...(input.schema ? { response_format: { type: 'json_object', json_schema: input.schema } } : {}),
    ...(parts.tools ? { tools: parts.tools, tool_choice: 'REQUIRED', strict_tools: true } : {}),
    ...thinkingField(parts.thinking),
  };
}

/** the Chat request's `thinking`, with only the parts that are set; nothing when neither is */
function thinkingField(thinking: NorthOptions['thinking']): { thinking?: Record<string, unknown> } {
  const type = thinking?.type;
  const budget = thinking?.tokenBudget;
  if (!type && !budget) return {};
  return { thinking: { ...(type ? { type } : {}), ...(budget ? { token_budget: budget } : {}) } };
}

/** the options of one call to North: its time limit (`timings.modelCall`), the token, and a JSON body's type */
function requestInit(
  o: NorthOptions, token: string, method: string, json: boolean, body?: BodyInit,
) {
  const type: Record<string, string> = json && body ? { 'Content-Type': 'application/json' } : {};
  const signal = callSignal(o.timeoutMs ?? control.timings.modelCall, method);
  return { method, signal, headers: { Authorization: `Bearer ${token}`, ...type }, body };
}
/** how long an upload may wait for North to process it (`timings.processWait`) */
const processWait = (o: NorthOptions) => o.processMs ?? control.timings.processWait;
const stillProcessing = (name: string, ms: number) =>
  new Error(`${SERVICE} was still processing ${name} after ${Math.round(ms / 1000)} seconds`);

interface UploadedFile {
  id: string;
  status: string;
  status_details?: string | null;
}

/** Poll metadata separately from upload and keep the original ID for failure cleanup (#1739). */
async function waitForProcessing(
  file: UploadedFile, name: string, wait: number, poll: () => Promise<UploadedFile>,
) {
  const until = Date.now() + wait;
  let status = file;
  while (status.status !== 'processed') {
    if (status.status === 'error') {
      const detail = status.status_details ? `: ${status.status_details}` : '';
      throw Object.assign(new Error(`${SERVICE} could not read ${name}${detail}`), { code: 'rejected' });
    }
    if (Date.now() >= until) throw stillProcessing(name, wait);
    status = await poll();
  }
}

/** The multipart body of an upload, with a file name North accepts. */
async function uploadForm(file: NorthFile, convert?: Converter) {
  const { name, bytes } = await northSpreadsheet(file, convert);
  // Decision (limits.fileMB): judged on the bytes about to be sent.
  const blob = new Blob([withinFileLimit(name, { bytes }).bytes as Uint8Array<ArrayBuffer>]);
  const form = new FormData();
  form.append('file', blob, latinName(name));
  return form;
}

/** Do not replay file creation or a kept conversation turn once North has seen it (#454, #1886). */
function retriesDrop(
  error: unknown, { method, signal }: ReturnType<typeof requestInit>, inference: boolean, received: boolean,
) {
  const mayReplay = !received || method !== 'POST' || inference;
  return mayReplay && !signal.aborted && retryDroppedRequest(error, method, inference);
}

/** wait for a new upload to be processed, and take it back off North when it never is (#1739) */
async function processedOrRemoved(
  uploaded: UploadedFile, name: string, wait: number, poll: () => Promise<UploadedFile>, remove: () => Promise<void>,
) {
  try {
    await waitForProcessing(uploaded, name, wait, poll);
  } catch (error) {
    // the upload could not be waited for; taking it back off is best effort, and why it failed is recorded
    await remove().catch((removing: unknown) => noted(removing, 'removing an upload that was not processed'));
    throw error;
  }
}

type NorthService = ModelService & {
  chat(input: Parameters<ModelService['complete']>[0] & Partial<ConverseInput>, report?: ReportUse): Promise<Conversed>;
  agentTools(): Promise<string[]>;
};

/** a chat reply as North's reference gives it; every field but the conversation is optional */
interface NorthChatReply {
  conversation_id: string;
  finish_reason?: string;
  messages?: {
    role?: string;
    content?: unknown;
    tool_calls?: {
      tool_call_id?: string | null; id?: string | null; function?: { name?: string | null; arguments?: string | null };
    }[] | null;
  }[];
  error?: NorthChatError | null;
  usage?: { tokens?: { input_tokens?: number | null; output_tokens?: number | null } | null } | null;
}

/** North's chat `error` object (NorthChatError): its code, message and context are all kept in the failure */
interface NorthChatError {
  message?: string;
  error_code?: string;
  context?: unknown;
}

/** the reasons North's reference lists for a chat that did not finish, each named in the failure */
function requireCompletedReply(
  finish: string | undefined, toolCalls: number, secrets: string[], refusal?: NorthChatError | null,
): void {
  // `finish_reason` is optional in the reference and says nothing of an absent one: the reply stands unless it
  // carries an `error`
  if (finish === undefined && !refusal) return;
  if (finish === 'COMPLETE' || finish === 'STOP_SEQUENCE' || (finish === 'TOOL_CALL' && toolCalls)) return;
  const code = refusal?.error_code ? ` ${refusal.error_code}` : '';
  const message = refusal?.message ? `: ${refusal.message}` : '';
  const context = refusal?.context === undefined ? '' : ` (context: ${JSON.stringify(refusal.context)})`;
  const said = `${SERVICE} did not finish the reply (${finish ?? 'no finish reason'}${code}${message}${context})`;
  throw new Error(withoutSecrets(said, secrets));
}

export function northService(o: NorthOptions): NorthService {
  const base = `${o.address.replace(/\/+$/, '')}/api`;
  const fetch = o.fetch ?? globalThis.fetch;
  const tiers = o.models;
  const pick = (m: string) => (m === 'fast' || m === 'standard' || m === 'thorough' ? tiers[m] : m);
  /**
   * each model's room for a reply and for a request: the control file's limits.outputTokens and limits.inputTokens, or less
   * where /v2/models says the model allows less (`max_tokens`, `context_length`); a model not listed there gets the
   * control file's. Sent as `max_tokens` with every chat (the reference's Chat page), so that North's own default
   * does not decide it.
   */
  const sized = new Map<string, { output: number; input: number }>();
  const limits = (m: string) => sized.get(pick(m)) ?? limitsOf();

  /** the requests North's conversation endpoints need (src/backend/northConversations.ts) */
  const conversationCalls = (model: string): ConversationCalls => ({
    model,
    async remove(conversation) {
      const path = `/v1/conversations/${encodeURIComponent(conversation)}`;
      // a signed-out cleanup is dropped (`get(0)` does not wait for a sign-in) and noted
      const token = await o.token.get(0);
      const reply = await fetch(base + path, requestInit(o, token, 'DELETE', true));
      // the provider's code and explanation are kept, read and redacted as for any failed call
      if (!reply.ok) throw await failure(reply, AbortSignal.timeout(CLEANUP_BODY_MS), token);
    },
    find: (conversation) => call('GET', `/v1/conversations/${encodeURIComponent(conversation)}`, undefined, { model }),
  });

  /** A refused token waits for sign-in. Busy replies and connection drops use their existing budgets. */
  async function call<T>(
    method: string, path: string, body?: BodyInit, { json = true, continuation = false, model, sentWith }: {
      json?: boolean; continuation?: boolean; model?: string;
      /** told the credential of the attempt that was answered, so a caller redacts that one, not a renewed one */
      sentWith?: (token: string) => void;
    } = {},
  ): Promise<T> {
    const inference = path === '/v1/chat' && !continuation;
    return retrying<T>(async () => {
      const token = await o.token.get();
      const init = requestInit(o, token, method, json, body);
      let reply: Response | undefined;
      let raw: string | undefined;
      try {
        reply = await fetch(base + path, init);
        if (reply.ok) raw = await readTextUntilAborted(reply, init.signal);
      } catch (error) {
        const ended = cutIfStopped(unreachable(error), init.signal);
        if (retriesDrop(error, init, inference, reply !== undefined)) {
          return { kind: 'drop', error: ended, secrets: [token] };
        }
        throw ended;
      }
      if (raw !== undefined) {
        const value = readJsonBody<T>(raw, [token], method === 'DELETE' ? reply : undefined);
        sentWith?.(token);
        return { kind: 'done', value };
      }
      if (credentialRefused(reply.status)) {
        o.token.refused(token);
        const error = refusedCredential(reply, [token], init.signal);
        return { kind: 'renew', error, secrets: [token] };
      }
      const e = await failure(reply, init.signal, token);
      const classified = classify({
        provider: 'north', status: e.status, headers: reply.headers, providerCode: e.northCode,
        text: e.message, upload: method === 'POST' && path === '/v1/files', cause: e,
      });
      if (classified && isKind(classified, 'toolong')) throw Object.assign(classified, { northCode: e.northCode });
      if (!e.retryable) throw e;
      reportBusyResponse(e.status, () => e.retryAfterMs);
      const error = unreachableError(e.message, e, {
        status: e.status, providerCode: e.northCode, retryAfterMs: e.retryAfterMs,
      });
      return {
        kind: 'busy', error: Object.assign(error, { northCode: e.northCode }), after: e.retryAfterMs, secrets: [token],
      };
    }, {
      provider: 'north', model,
      tries: (o.busyTries ?? control.limits.busyTries) - 1, dropTries: o.dropTries ?? control.limits.dropTries,
      firstMs: retryFirstMs(), busyCapMs: RETRY_AFTER_MAX_MS, method, wait: o.sleep,
    });
  }
  const fileStatus = (id: string) => call<UploadedFile>('GET', `/v1/files/${encodeURIComponent(id)}`);
  const statusPoll = (i: string) => () => retryWaitFor(undefined, o.sleep)(o.pollMs ?? 1000).then(() => fileStatus(i));
  return {
    async checkSignIn() { await call('GET', '/v1/users/me'); },
    outputLimit: (m: string) => limits(m).output,
    inputLimit: (m: string) => limits(m).input,
    modelId: pick,
    async whoami() {
      // The signed-in name is the email North's whoami returns, unchanged
      const me = await call<{ email?: string }>('GET', '/v1/users/me');
      return { name: me.email ?? '' };
    },
    async models() {
      const models: { id: string; name: string }[] = [];
      let next: string | null | undefined;
      do {
        const q = new URLSearchParams({ limit: '100', ...(next ? { next_token: next } : {}) });
        const page = await call<ModelsPage>('GET', `/v2/models?${q}`);
        for (const m of page.data) {
          models.push({ id: m.name, name: m.display_name || m.name });
          sized.set(m.name, limitsOf({ maxTokens: m.max_tokens, contextLength: m.context_length }));
        }
        next = page.next_token;
      } while (next);
      const missing = (['fast', 'standard', 'thorough'] as const).filter((t) => !models.some((m) => m.id === tiers[t]));
      if (missing.length) throw new Error(`${SERVICE} does not offer ${missing.map((t) => `${tiers[t]} (the ${t} model in the control file)`).join(', ')}.`);
      return { models, default: tiers.standard, ...tiers };
    },
    async complete(input, report, recordPromptChars) {
      let answered: Conversed;
      try {
        answered = await this.chat(withJoinedShared(input, recordPromptChars), report);
      } catch (error) {
        const stored = (error as { storedConversation?: string }).storedConversation;
        dropOneOffConversation(conversationCalls(pick(input.model)), stored, input.files);
        throw error;
      }
      dropOneOffConversation(conversationCalls(pick(input.model)), answered.conversation, input.files);
      return answered.text;
    },
    // A conversation the app keeps carries on in North's own: North holds what was said, so a turn sends only
    // what is new. Its system message goes with the first turn only; a conversation North no longer has is 'gone'.
    async converse(input, report) {
      try { return await this.chat(input.conversation ? { ...input, system: undefined } : input, report); }
      catch (e) {
        const refused = input.conversation && e instanceof NorthError && e.status === 404;
        if (refused && await conversationMissing(conversationCalls(pick(input.model)), input.conversation!)) throw Object.assign(e, { code: 'gone' });
        throw e;
      }
    },
    async chat(input, report) {
      let sentToken = '';
      const messages = [...(input.system ? [{ role: 'system', content: input.system }] : []), ...(input.results ?? []).map((x) => ({ role: 'tool', tool_call_id: x.id, content: x.text })), { role: 'user', content: input.prompt }];
      // `tools` on the reference's Chat page: "If None, use agent tools". A call that lists tools therefore does not
      // use them, and the control file's north.hostedTools are named alongside (the reference's `north_tool` type)
      const tools = input.tools && [...input.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })), ...(o.hostedTools ?? []).map((name) => ({ type: 'north_tool', north_tool: { name } }))];
      const model = pick(input.model);
      const maxTokens = limits(input.model).output;
      const sent = chatBody(input, { model, maxTokens, messages, tools, thinking: o.thinking });
      const r = await call<NorthChatReply>('POST', '/v1/chat', JSON.stringify(sent), {
        continuation: !!input.conversation, model, sentWith: (token) => { sentToken = token; },
      });
      const usage = r.usage?.tokens;
      const inputTokens = usage?.input_tokens;
      const outputTokens = usage?.output_tokens;
      if (typeof inputTokens === 'number' && typeof outputTokens === 'number') {
        report?.({ input: inputTokens, output: outputTokens });
      }
      const said = (r.messages ?? []).filter((m) => (m.role ?? 'assistant') === 'assistant');
      const text = said.map((m) => textOf(m.content)).join('');
      const calls = said.flatMap((m) => m.tool_calls ?? []).map((c, i) => toolCall(
        c.tool_call_id || c.id || `call_${i + 1}`, c.function?.name ?? '', c.function?.arguments));
      const finish = r.finish_reason;
      try {
        // see claude.ts
        if (finish === 'MAX_TOKENS') throw cutOff(`${SERVICE}'s reply was cut off at its length limit`, text);
        requireCompletedReply(finish, calls.length, [sentToken], r.error);
      } catch (error) {
        // North stored this conversation although its reply is unusable: the one-off call deletes it (`complete`)
        throw Object.assign(error as Error, { storedConversation: r.conversation_id });
      }
      // what the conversation now holds: this turn's input (everything before it) and its reply
      const tokens = typeof inputTokens === 'number' ? inputTokens + (outputTokens ?? 0) : undefined;
      return { text, conversation: r.conversation_id, ...(tokens !== undefined ? { tokens } : {}), ...(calls.length ? { calls } : {}) };
    },
    async upload(file) {
      const form = await uploadForm(file, o.convert);
      const uploaded = await call<UploadedFile>('POST', '/v1/files', form, { json: false });
      const remove = () => this.remove(uploaded.id);
      await processedOrRemoved(uploaded, file.name, processWait(o), statusPoll(uploaded.id), remove);
      return uploaded.id;
    },
    /** wait until the file status reads "processed" (another PC's upload may still be processing) */
    async ready(fileId) {
      await waitForProcessing(await fileStatus(fileId), fileId, processWait(o), statusPoll(fileId));
    },
    async remove(fileId) {
      const path = `/v1/files/${encodeURIComponent(fileId)}`;
      // the reference's DeleteFileResponse is `{id, deleted}`: `deleted: false` is a file still held, not ignored
      const remove = async () => {
        const receipt = await call<{ deleted?: boolean } | null>('DELETE', path);
        if (receipt?.deleted === false) throw new Error(`${SERVICE} did not delete file ${fileId}`);
      };
      await confirmFileDeletion(fileId, remove, () => call('GET', path),
        (error) => error instanceof NorthError && error.status === 404, {
          provider: 'north', tries: (o.busyTries ?? control.limits.busyTries) - 1,
          firstMs: retryFirstMs(), wait: o.sleep,
        });
    },
    /**
     * the names of North's own tools that the person's agents use (GET /v1/agents, the reference's List Agents page),
     * for north.hostedTools
     */
    agentTools: () => northAgentTools((path) => call<AgentTools[]>('GET', path)),
    async list() {
      const out: { id: string; name: string }[] = []; let next: string | null | undefined;
      do {
        const q = new URLSearchParams({ limit: '1000', ...(next ? { next_token: next } : {}) });
        const page = await call<{ data: { id: string; filename: string }[]; next_token?: string | null }>('GET', `/v1/files?${q}`);
        for (const f of page.data) out.push({ id: f.id, name: f.filename });
        next = page.next_token;
      } while (next);
      return out;
    },
  };
}

/** one page of List models */
interface ModelsPage {
  data: { name: string; display_name?: string; max_tokens?: number | null; context_length?: number | null }[];
  next_token?: string | null;
}

/** the part of an agent in List Agents that names its tools */
interface AgentTools {
  tools?: { type?: string; north_tool?: { name?: string } }[] | null;
}

/** The names of the North tools agents use. List Agents pages with `offset` and `limit`; a short page is the last. */
async function northAgentTools(get: (path: string) => Promise<AgentTools[]>): Promise<string[]> {
  const names = new Set<string>();
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const agents = await get(`/v1/agents?offset=${offset}&limit=${limit}`);
    for (const agent of agents) {
      for (const tool of agent.tools ?? []) {
        if (tool.type === 'north_tool' && tool.north_tool?.name) names.add(tool.north_tool.name);
      }
    }
    if (agents.length < limit) return [...names].sort();
  }
}

/** the text of an assistant message: a plain string, or the `text` parts of a list (thinking and other parts left out) */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('');
}

interface NorthBody {
  /** the error response's other fields (north.json NorthErrorResponse), kept in the message for a support request */
  error_type?: string;
  request_id?: string;
  trace_id?: string;
  error_code?: string;
  message?: string;
  is_retryable?: boolean;
  details?: { retry_after_seconds?: unknown } & Record<string, unknown>;
  context?: unknown;
}

/** North's error shape read from a reply's text; text that is not JSON (a proxy's page) has none, and is kept whole */
function northBody(raw: string): NorthBody {
  try {
    return (JSON.parse(raw) as NorthBody | null) ?? {};
  } catch (error) {
    expected(error, SyntaxError);
    return {};
  }
}

/** how long a failed one-off cleanup's error body may take to read */
const CLEANUP_BODY_MS = 15_000;
/**
 * North's reference: "Only `rate_limit_error` and `overloaded_error` are retryable" (HTTP 429 and 503); an
 * `internal_error` (500) is not, and a body saying `is_retryable: false` is not.
 */
const northRetryableStatus = (status: number) => status === 429 || status === 503;
const northRetryableCode = (code: string) => code === 'rate_limit_error' || code === 'overloaded_error';

/** the error response's type, request id, trace id and details, as the response gave them; none when it has none */
function errorFields(b: NorthBody): string {
  const fields = [
    ['error_type', b.error_type], ['request_id', b.request_id], ['trace_id', b.trace_id],
    ['details', b.details === undefined ? undefined : JSON.stringify(b.details)],
  ].flatMap(([name, value]) => (value === undefined ? [] : [`${name}: ${value}`]));
  return fields.length ? ` (${fields.join(', ')})` : '';
}

/** a failed response as a NorthError, read from North's error shape where it is one */
async function failure(r: Response, signal: AbortSignal, token: string): Promise<NorthError> {
  const { status } = r;
  const isBusy = northRetryableStatus(status);
  const denied = permissionDenied(status);
  const raw = await readDiagnosticText(r, signal, (error) => {
    // A busy status or permission refusal is already known even when its error body times out (#1886).
    if (!isBusy && !denied && (signal.aborted || requestAborted(error))) {
      throw cutIfStopped(unreachable(error), signal);
    }
    // The body could not be read: the status says what it can, and the error says why the rest is missing.
    return unreadBody(error);
  });
  const b = northBody(raw);
  const code = b.error_code ?? r.headers.get('x-north-error-code') ?? '';
  const after = retryDelayMs(r.headers) ?? retryAfterMs(b.details?.retry_after_seconds);
  // `internal_error` is never retryable, whatever the status that carries it
  const retryable = !denied && b.is_retryable !== false && code !== 'internal_error'
    && (isBusy || northRetryableCode(code));
  // a service may echo the request back: the credential it carried is removed
  const context = b.context === undefined ? '' : ` (context: ${JSON.stringify(b.context)})`;
  const said = withoutSecrets(`${b.message ?? (raw.trim() || r.statusText)}${context}${errorFields(b)}`, [token]);
  const message = `${SERVICE} said ${status}${code ? ` ${code}` : ''}: ${said}`;
  return new NorthError(message, status, code, retryable, after);
}
