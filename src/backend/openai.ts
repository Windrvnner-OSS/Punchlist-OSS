/**
 * A model service for any server that speaks the OpenAI-compatible API: OpenAI itself, or an organization's own
 * open-source models behind a compatible server. It implements ModelService (src/backend/service.ts), including chat.
 * Choose a compatible route in `models.service` (decisions: AI and models; src/backend/model.ts).
 *
 * Two ways of asking, chosen by `api`:
 * - 'responses' (the default): the Responses API (POST /responses). It is the one that keeps conversations on the server
 *   (`previous_response_id`, decisions: Long conversations) and that reads documents other than PDFs by file id.
 * - 'chat': chat completions (POST /chat/completions), which most compatible servers offer. It keeps no conversation, so
 *   this connector keeps each one in memory and resends it; servers with prefix caching read the repeated part cheaply.
 *   Only PDFs can be named by file id here, so a text document (a spreadsheet included, once converted) is kept in
 *   memory instead of the server's store and goes in the message as text; it is listed under a local id, so after a
 *   restart the store keeper finds it gone and gives it again. A server with no file store at all can still read text.
 *
 * Routes with a file store upload once (`/files`, purpose "user_data") and refer to files by ID in a call.
 * The store keeper lists and trims files with that purpose. Azure sends the documents inline. LibreOffice converts
 * spreadsheets to .txt so they can be read as text. The connector calls the API with fetch.
 *
 * The connector uses the shared HTTP retry policy up to `maxRetries`. After a connection drop it repeats only
 * reads, deletes, new inference or requests that never went out (#454, #1886). A request past `timeoutMs`
 * (control: timings.modelCall) or one that cannot be repeated counts as `unreachable` immediately. A refused key from
 * a sign-in (401) asks for a new one and waits. A permission refusal (403) fails that call without dropping the key.
 */
import { openTalk } from './talkStore';
import {
  hasMemoryTool, hasUserMessage, NO_RESULT, toolCall, toolResultText, withJoinedShared,
  type ModelService, type ReportUse, type TokenUse, type ToolCall, type ToolResult, type ToolSpec,
} from './service';
import { addUse } from './usageCount';
import { callSignal, credentialFrom, type SignInToken } from './signInToken';
import { documentText } from './documentData';
import { inlineDocuments } from './inlineDocuments';
import type { Converter } from './convert';
import { directWorkbookReader, isStorableWorkbook, storable } from './modelDocuments';
import { SERVICE, control } from '../control';
import { chained, isKind, withoutSecrets } from '../domain/errors';
import { classify, errorEnvelope, ModelError } from './modelError';
import { cutOff as cutOffError, limitsOf } from './limits';
import { providerStopped } from './providerStopped';
import { chatChoice, declinedReply } from './openaiChatStop';
import {
  confirmFileDeletion, credentialRefused, dropBody, readDiagnosticText, readJsonBody, readTextKeepingDenial,
  refusedCredential,
  retryDelayMs, retryFirstMs, retrying, shouldRetry, unreadBody,
  retryDroppedRequest, unreachableError,
} from './requestRetry';
import { reportBusyResponse } from './modelGate';
import { chatCap } from './chatCap';
import { refusedTurn, responseMissing } from './openaiResponses';
import { type TierEfforts, withEffort } from './modelEffort';
import { assertOffered, planAttempt, rejectTooLong, replyBody } from './chatgptRoute';
import { compactionField, responsesOpening } from './responsesCompaction';
import { planConversations } from './chatgptTalk';
import { cutIfStopped } from './stopped';
import type { Responded } from './openaiResponded';
import type { ReplySchema } from './replySchema';

interface OpenAiOptions {
  /** the server's API root, such as https://api.openai.com/v1 */
  base: string;
  /** which API to ask on: the Responses API (the default), or chat completions for a server without it */
  api?: 'responses' | 'chat';
  /** Azure Responses uses resource keys and inline PDFs. The gateway also uses the authenticated stand-alone route. */
  route?: 'azure' | 'gateway' | 'chatgpt';
  /** the API key, or where the person's signed-in key comes from: calls wait while there is none */
  key: string | SignInToken;
  /** the model for each tier, as the server names them */
  models: { fast: string; standard: string; thorough: string };
  /** the reasoning effort for each tier's model; a tier left out sends none and the service's own default applies */
  efforts?: TierEfforts;
  /** who whoami() names; without it whoami() fails and the PC's signed-in user is used (src/backend/session.ts) */
  who?: string;
  /** LibreOffice, for reading a spreadsheet as text; without it a spreadsheet cannot be uploaded */
  convert?: Converter;
  /** for tests: stands in for the network */
  fetch?: typeof fetch;
  /** waits on a busy or failing server before it counts as unreachable; 2 unless set */
  maxRetries?: number;
  /** the first wait in milliseconds, doubling each time; 1000 unless set */
  retryMs?: number;
  /** how long one request may take, reply included, before it counts as unreachable; 10 minutes unless set */
  timeoutMs?: number;
}

/**
 * OpenAI's published rule: json_schema structured outputs work on gpt-4o-mini, gpt-4o-2024-08-06 and later models
 * (developers.openai.com/api/docs/guides/structured-outputs). A model id the rule does not name keeps the prompt path,
 * and so do o1-mini and the Realtime models, whose model pages list Structured outputs as not supported
 * (developers.openai.com/api/docs/models/o1-mini, .../gpt-4o-realtime-preview).
 */
const OPENAI_STRUCTURED_MODELS =
  /^(?!o1-mini|[^ ]*realtime)(?:gpt-4o(?!-2024-05-13)|chatgpt-4o|gpt-4\.1|gpt-[5-9]|o\d)/;

/** OpenAI's API host and its data-residency hosts, such as eu.api.openai.com (OpenAI's data residency guide) */
const OPENAI_HOST = /^(?:[a-z]{2}\.)?api\.openai\.com$/;

/** whether the server is OpenAI's own API (an API key on api.openai.com), not a compatible server or gateway */
function isOpenAiApi(o: OpenAiOptions): boolean {
  return o.route === undefined && OPENAI_HOST.test(new URL(o.base).hostname);
}

/** whether the reply schema goes to this server and model: Azure, the ChatGPT account, or OpenAI's rule models */
function sendsReplySchema(o: OpenAiOptions, model: string): boolean {
  if (o.route === 'azure' || (o.route === 'chatgpt' && o.api !== 'chat')) return true;
  return isOpenAiApi(o) && OPENAI_STRUCTURED_MODELS.test(model);
}

/**
 * The reply schema in the Responses API's `text.format`, or in chat completions' `response_format` (both documented in
 * OpenAI's Structured Outputs guide). Azure OpenAI and the ChatGPT account send it whatever the deployment or model is
 * named, as vercel/ai's azure provider does (openai-responses-language-model.ts:846-857 and
 * openai-chat-language-model.ts:262, Apache-2.0): a deployment name does not reveal its model. OpenAI's own API sends
 * it for the models its published rule names. An OpenAI-compatible server or gateway gets none: vercel/ai's
 * openai-compatible provider sends it only when the server is declared to support it, which is off by default
 * (openai-compatible-model-catalog.ts:87).
 */
function structuredReplyFields(o: OpenAiOptions, model: string, schema?: ReplySchema) {
  if (!schema || !sendsReplySchema(o, model)) return {};
  const format = { name: 'reply', schema, strict: true };
  return o.api === 'chat'
    ? { response_format: { type: 'json_schema', json_schema: format } }
    : { text: { format: { type: 'json_schema', ...format } } };
}

type Reply =
  | { ok: true; status: number; statusText?: string; text: string; secrets?: string[] }
  | { ok: false; status: number; failure: ModelError };
type Attempt =
  | { kind: 'reply'; reply: Reply }
  | { kind: 'signedOut'; error: Promise<ModelError> }
  | {
    kind: 'retry';
    problem: string;
    cause?: unknown;
    retryAfterMs?: number;
    status?: number;
    providerCode?: string;
  };
type SkipBody = (status: number) => boolean;

type RequestOptions = { skipBody?: SkipBody; inference?: boolean; report?: ReportUse; model?: string };

function canRetryConnection(
  error: unknown, method: string, signal: AbortSignal, inference = false, reply?: Response,
): boolean {
  if (signal.aborted || (reply && !reply.ok)) return false;
  // Headers confirm that a file creation or remote conversation turn reached the server.
  if (reply && !inference && method !== 'GET' && method !== 'DELETE') return false;
  return retryDroppedRequest(error, method, inference);
}

function readOpenAiText(
  response: Response, signal: AbortSignal, mayRetry: boolean, vetoed: boolean,
): Promise<string> {
  if (mayRetry) return readDiagnosticText(response, signal);
  return readTextKeepingDenial(response, signal).catch((error: unknown) => {
    if (response.ok || !vetoed) throw error;
    return unreadBody(error);
  });
}

/**
 * An `incomplete` response by its documented reason (`incomplete_details.reason`): `max_output_tokens` is a length
 * cut-off and `content_filter` a refusal. `max_messages`, `steered` and `reasoning_deadline_exceeded` are not a
 * length limit.
 */
function incompleteReply(
  reason: string | undefined, text: string, cutOff: (text: string, reason: string) => Error, refusal?: string,
): Error {
  if (reason === 'content_filter') return declinedReply('incomplete: content_filter', refusal);
  if (reason === 'max_output_tokens') return cutOff(text, 'incomplete: max_output_tokens');
  return new Error(`${SERVICE} did not finish the reply (incomplete: ${reason ?? 'no reason given'})`);
}

/** Decision: No error is thrown away. Keep the provider's explanation of a failed response. */
function requireCompletedReply(reply: Responded): void {
  // the Response object's `status` also lists `cancelled`, `queued` and `in_progress`; none is a finished reply
  if (reply.status === 'cancelled' || reply.status === 'queued' || reply.status === 'in_progress') {
    throw new Error(`${SERVICE} did not finish the reply (status ${reply.status})`);
  }
  if (reply.status !== 'failed') return;
  const refusal = reply.error;
  const message = refusal?.message ?? refusal?.diagnostic;   // the ChatGPT route's stream puts it in `diagnostic`
  const code = refusal?.code ? ` (${refusal.code})` : '';
  throw new Error(`${SERVICE} did not finish the reply${code}${message ? `: ${message}` : ''}`, {
    cause: refusal?.diagnostic,
  });
}

function countUsage(
  report: ReportUse | undefined, input?: number, output?: number, cacheRead?: number,
): number | undefined {
  // a block missing either count is not reported: the call shows as unreported rather than as a part of its cost
  if (typeof input === 'number' && typeof output === 'number') {
    report?.({ input, output, ...(typeof cacheRead === 'number' ? { cacheRead } : {}) });
  }
  return typeof input === 'number' ? input + (output ?? 0) : undefined;
}

export function openAiService(o: OpenAiOptions): ModelService {
  const base = o.base.replace(/\/+$/, ''), go = o.fetch ?? fetch;
  // room for a reply, and for a request (control: limits.outputTokens, limits.inputTokens): see claude.ts
  const { output: MAX_TOKENS, input: MAX_INPUT } = limitsOf();
  const tier = (m: string) => (m === 'fast' || m === 'standard' || m === 'thorough' ? o.models[m] : m);
  const inline = o.route === 'azure' || o.route === 'chatgpt' ? inlineDocuments(o.convert) : undefined;
  const maxRetries = o.maxRetries ?? control.limits.aiRetries;
  const noFileStore = (status: number) => status === 404 && o.api === 'chat';
  /** Receipt includes the response body so eligible drops share the request's retry budget. */
  async function request(path: string, init: RequestInit = {}, options: RequestOptions = {}): Promise<Reply> {
    return retrying<Reply>(async () => {
      const { token, kind } = await credentialFrom(o.key);
      const headers = new Headers(init.headers);
      if (o.route === 'azure' && kind === 'apiKey') headers.set('api-key', token);
      else headers.set('authorization', `Bearer ${token}`);
      const attempt = await send(path, { ...init, headers }, options, token);
      switch (attempt.kind) {
        case 'reply': {
          const { reply } = attempt;
          const value = reply.ok ? { ...reply, secrets: [token] } : reply;
          return { kind: 'done', value };
        }
        case 'signedOut':
          return { kind: 'renew', error: attempt.error, secrets: [token] };
        case 'retry': {
          const { status, providerCode, retryAfterMs: after } = attempt;
          const error = unreachableError(attempt.problem, attempt.cause, { status, providerCode, retryAfterMs: after });
          return { kind: status ? 'busy' : 'drop', error, after, secrets: [token] };
        }
      }
    }, {
      provider: o.route ?? 'openai', model: options.model,
      tries: maxRetries, firstMs: retryFirstMs(o.retryMs), method: init.method,
    });
  }

  /** Send one HTTP attempt and read its body with the same deadline as the headers. */
  async function send(
    path: string, init: RequestInit, { skipBody, inference, report }: RequestOptions, token: string,
  ): Promise<Attempt> {
    const signal = callSignal(o.timeoutMs ?? control.timings.modelCall, init.method);
    let response: Response | undefined;
    try {
      response = await go(`${base}${path}`, { ...init, signal, ...(o.route ? { redirect: 'error' } : {}) });
      return await readAttempt(response, skipBody, path, signal, token, report, init.method);
    } catch (e) {
      if (e instanceof ModelError) throw e;
      const problem = `${SERVICE} ${response ? 'stopped answering' : 'could not be reached'}`;
      if (!canRetryConnection(e, init.method ?? 'GET', signal, inference, response)) {
        throw cutIfStopped(unreachableError(problem, e), signal);
      }
      return { kind: 'retry', problem, cause: e };
    }
  }

  async function readAttempt(
    response: Response, skipBody: SkipBody | undefined, path: string, signal: AbortSignal,
    token: string, report?: ReportUse, method?: string,
  ): Promise<Attempt> {
    const { status, ok } = response;
    if (credentialRefused(status) && typeof o.key !== 'string') {
      o.key.refused(token);
      return { kind: 'signedOut', error: refusedCredential(response, [token], signal) };
    }
    const planned = o.route === 'chatgpt'
      ? await planAttempt(response, path === '/responses', signal, report, token) : undefined;
    if (planned) return planned;
    const mayRetry = !ok && shouldRetry(status, response.headers);
    const vetoed = response.headers.get('x-should-retry') === 'false';
    const skip = skipBody?.(status) && (ok || (!mayRetry && status !== 402 && status !== 429));
    if (skip) dropBody(response);
    const text = skip ? '' : await readOpenAiText(response, signal, mayRetry, vetoed);
    if (ok) return { kind: 'reply', reply: { ok, status, statusText: response.statusText, text } };
    const clean = withoutSecrets(text, [token]);
    const err = errorEnvelope(clean);
    const said = err?.message ?? clean;
    const provider = o.route === 'chatgpt' ? 'chatgpt' : 'openai';
    const failure = classify({
      provider, status, headers: response.headers, providerCode: err?.code ?? undefined,
      text: said, upload: path === '/files' && method === 'POST',
      cause: clean,   // the whole body: its message alone leaves out `innererror`, `param` and the rest
    }) ?? new ModelError(said, clean, { status });
    if (failure.reason === 'quota') throw failure;
    if (isKind(failure, 'unreachable')) {
      const after = retryDelayMs(response.headers, Date.now(), o.route === 'azure');
      reportBusyResponse(status, () => after);
      return {
        kind: 'retry', problem: `${SERVICE} is busy (${status})`,
        status, providerCode: failure.providerCode, cause: said, retryAfterMs: after,
      };
    }
    failure.message = `${SERVICE} said ${status}: ${said}`;
    Object.assign(failure, { param: err?.param ?? undefined });
    return { kind: 'reply', reply: { ok: false, status, failure } };
  }

  /** Read successful JSON, or surface a refusal already classified at the connector edge. */
  function parseReply<T>(r: Reply): T {
    if (r.ok) return readJsonBody<T>(r.text, r.secrets);
    throw r.failure;
  }
  const post = <T>(path: string, payload: Record<string, unknown>, options: RequestOptions = { inference: true }) =>
    request(path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    }, {
      ...options, model: typeof payload.model === 'string' ? payload.model : undefined,
    }).then((r) => parseReply<T>(r));
  const cutOff = (text: string | undefined, reason: string) => cutOffError(
    providerStopped(`${SERVICE}'s reply was cut off at ${MAX_TOKENS} tokens`, reason), text,
  );   // see claude.ts
  // a message's documents and question, as each API writes them
  const inputParts = (files: string[] | undefined, text: string) => {
    const documents = inline?.parts(files, (file) => file.type === 'application/pdf'
      ? { type: 'input_file', filename: file.name, file_data: `data:application/pdf;base64,${file.data}` }
      : { type: 'input_text', text: documentText(file.name, file.data) });
    const parts = documents ?? (files ?? []).map((id) => ({ type: 'input_file', file_id: id }));
    return [...parts, { type: 'input_text', text }];
  };
  /** one file on chat completions: a text document kept here goes in as fenced text, a PDF by its file id */
  const chatFilePart = (id: string) => {
    const kept = local.get(id);
    // a text document the store keeper rotated out of this connector's memory is refused as a lost file (#411)
    if (!kept && id.startsWith('local_')) {
      throw Object.assign(new Error(`${SERVICE} no longer has this document.`), { status: 404 });
    }
    if (!kept) return { type: 'file', file: { file_id: id } };
    return { type: 'text', text: documentText(kept.name, kept.text) };
  };
  const chatParts = (files: string[] | undefined, text: string) =>
    [...(files ?? []).map(chatFilePart), { type: 'text', text }];
  const local = new Map<string, { name: string; text: string }>();
  let localN = 0;

  const talks = new Map<string, ChatMessage[]>(); let talkN = 0;                 // the conversations kept here, on chat completions
  const pending = new Map<string, string[]>();                                      // a response's id → the tools it called, still to be answered
  /** the tools a response called, asked of the server when this PC did not make it (the conversation began on another PC, or before a restart) */
  async function calledIn(id: string): Promise<string[]> {
    try {
      const reply = parseReply<Responded>(await request(`/responses/${encodeURIComponent(id)}`));
      return (reply.output ?? []).flatMap((i) => (i.type === 'function_call' && i.call_id ? [i.call_id] : []));
    } catch (error) {
      if ((error as { status?: number } | null)?.status !== 404) throw error;
      const missing = chained(`${SERVICE} no longer has this conversation`, error);
      missing.code = 'gone';
      throw missing;
    }
  }
  /** Retrieve a response, named by the model of the turn that asks (src/backend/openaiResponses.ts) */
  const retrieveResponse = (model: string) => async (id: string) =>
    parseReply<Responded>(await request(`/responses/${encodeURIComponent(id)}`, {}, { model }));

  /** the ChatGPT route resends each call's arguments as the model wrote them (chatgptTalk.ts), so they are kept */
  const withWritten = (call: ToolCall, arguments_: unknown): ToolCall =>
    o.route === 'chatgpt' && typeof arguments_ === 'string' ? { ...call, raw: arguments_ } : call;

  /** one call to the Responses API: its id, the reply's text, the tools it called and the tokens the conversation now holds */
  type Responding = {
    id: string; text: string; calls: ToolCall[]; reasoning: Record<string, unknown>[]; tokens?: number;
    compacted?: true;
  };
  async function respond(payload: Record<string, unknown>, report?: ReportUse): Promise<Responding> {
    const inference = !payload.previous_response_id;
    const sent = withEffort(payload, o, 'responses');
    const r = await post<Responded>('/responses', replyBody(o.route, sent, MAX_TOKENS), { inference, report });
    const usage = r.usage;
    const tokens = countUsage(
      report, usage?.input_tokens, usage?.output_tokens, usage?.input_tokens_details?.cached_tokens,
    );
    rejectTooLong(o.route, r);
    requireCompletedReply(r);
    const out = r.output ?? []; const parts = out.flatMap((i) => (i.type === 'message' ? i.content ?? [] : []));
    const said = parts.map((c) => (c.type === 'output_text' ? c.text ?? '' : '')).join('');
    const refused = parts.find((c) => c.type === 'refusal');
    if (r.status === 'incomplete') throw incompleteReply(r.incomplete_details?.reason, said, cutOff, refused?.refusal);
    if (refused) throw declinedReply(undefined, refused.refusal);
    const calls = out.flatMap((i) => (i.type === 'function_call' && i.call_id
      ? [withWritten(toolCall(i.call_id, i.name ?? '', i.arguments), i.arguments)] : []));
    // reasoning items go back with the tool results on a route that keeps nothing (chatgptTalk.ts)
    const reasoning = out.filter((i) => i.type === 'reasoning');
    // the guide: a compaction item in the output says the server summarized the context before it
    const compacted = out.some((i) => i.type === 'compaction');
    return {
      id: r.id, text: said, calls, reasoning, ...(tokens !== undefined ? { tokens } : {}),
      ...(compacted ? { compacted: true as const } : {}),
    };
  }
  /** one call to chat completions: the reply's text, the tools it called, the message to keep and the tokens it holds */
  type Chatting = { text: string; calls: ToolCall[]; message: ChatMessage; tokens?: number };
  async function chat(payload: Record<string, unknown>, report?: ReportUse): Promise<Chatting> {
    const sent = withEffort(payload, o, 'chat');
    const r = await post<ChatReply>('/chat/completions', { ...sent, ...chatCap(o.route, MAX_TOKENS) });
    const usage = r.usage;
    const tokens = countUsage(
      report, usage?.prompt_tokens, usage?.completion_tokens, usage?.prompt_tokens_details?.cached_tokens,
    );
    const c = chatChoice(r, cutOff);
    const calls = (c.message?.tool_calls ?? [])
      .map((x) => toolCall(x.id, x.function?.name ?? '', x.function?.arguments));
    const text = typeof c.message?.content === 'string' ? c.message.content : '';
    return { text, calls, message: { role: 'assistant', content: text || null, ...(c.message?.tool_calls?.length ? { tool_calls: c.message.tool_calls } : {}) }, ...(tokens !== undefined ? { tokens } : {}) };
  }

  async function askPlan(payload: Record<string, unknown>, reportFailed?: ReportUse) {
    let usage: TokenUse | undefined;
    try {
      const answer = await respond(payload, (counts) => { usage = addUse(usage, counts); });
      return { ...answer, usage };  // text, tokens and the tools it called
    } catch (error) {
      // There is no Answer to carry the token counts on a paid refusal.
      if (usage) reportFailed?.(usage);
      throw error;
    }
  }

  const planTalk = planConversations({ ask: askPlan, parts: inputParts, model: tier });

  return {
    // OpenAI and Azure Responses compact a long conversation themselves; gateways (open-source servers), chat
    // completions and the ChatGPT account route do not
    ...(o.api === 'chat' || o.route === 'chatgpt' || o.route === 'gateway' ? {} : { compaction: 'server' as const }),
    prepareWorkbook: inline?.prepareWorkbook ?? directWorkbookReader(o.convert),
    inlineTextBytes(files) {
      if (inline) return inline.textSize(files, (file) => documentText(file.name, file.data));
      return files.reduce((sum, id) => {
        const file = local.get(id);
        return sum + (file ? Buffer.byteLength(documentText(file.name, file.text)) : 0);
      }, 0);
    },
    // the model list needs the key and runs nothing; a server without one (404) still let the key through
    async checkSignIn() {
      const r = await request('/models', undefined, { skipBody: () => true });
      if (!r.ok && (r.status !== 404 || o.route === 'azure')) {
        parseReply(r);
      }
    },
    outputLimit: () => MAX_TOKENS,
    inputLimit: () => MAX_INPUT,
    async whoami() { if (!o.who) throw new Error('this server does not say who is signed in'); return { name: o.who }; },
    async models() {
      if (o.route === 'chatgpt') assertOffered(parseReply(await request('/models')), Object.values(o.models));
      const ids = [...new Set([o.models.fast, o.models.standard, o.models.thorough])];
      return { models: ids.map((id) => ({ id, name: id })), default: o.models.standard, ...o.models };
    },
    async complete(input, report, recordPromptChars) {
      const { model, system, files, prompt } = withJoinedShared(input, recordPromptChars);
      if (o.api === 'chat') {
        const messages = [
          ...(system ? [{ role: 'system', content: system }] : []),
          { role: 'user', content: chatParts(files, prompt) },
        ];
        const reply = structuredReplyFields(o, tier(model), input.schema);
        return (await chat({ model: tier(model), messages, ...reply }, report)).text;
      }
      return (await respond({
        model: tier(model), ...(system ? { instructions: system } : {}), store: false,
        ...structuredReplyFields(o, tier(model), input.schema),
        input: [{ role: 'user', content: inputParts(files, prompt) }],
      }, report)).text;
    },
    // A chat's conversation. On the Responses API the server keeps it: each turn names the last response by its id
    // and sends only what is new, and the system prompt goes in as the first turn's opening message, since `instructions`
    // are not carried on. On chat completions it is kept here and resent; after a restart it is gone, and the app carries
    // on in a new conversation told the earlier chat. Every tool the model called on the turn before is answered
    // first, as both APIs require: with its result, or a plain note when it has none.
    async converse(request, report) {
      const input = withJoinedShared(request);
      if (o.route === 'chatgpt') return planTalk(input, report);
      const model = tier(input.model);
      const user = hasUserMessage(input);
      if (o.api === 'chat') {
        const newId = () => `talk_${++talkN}_${Date.now().toString(36)}`;
        const fresh = (): ChatMessage[] => (input.system ? [{ role: 'system', content: input.system }] : []);
        const { id, talk: c } = openTalk(talks, input.conversation, SERVICE, fresh, newId);
        const before = c.at(-1)?.tool_calls?.map((x) => x.id) ?? [];
        const messages: ChatMessage[] = [
          ...c, ...answeredCalls(before, input.results).map((result) => ({
            role: 'tool', tool_call_id: result.id, content: result.text,
          })),
        ];
        if (user) messages.push({ role: 'user', content: chatParts(input.files, input.prompt) });
        const r = await chat({ model, messages, ...functionTools(input.tools, chatFunction) }, report);
        talks.set(id, [...messages, r.message]);                                 // kept only once the turn is whole
        return { text: r.text, conversation: id, ...(r.tokens !== undefined ? { tokens: r.tokens } : {}), ...(r.calls.length ? { calls: r.calls } : {}) };
      }
      const last = input.conversation;
      const before = last ? pending.get(last) ?? await calledIn(last) : [];
      let r: Awaited<ReturnType<typeof respond>>;
      const opening = responsesOpening(input, last);
      const threshold = input.compactAt;
      const results = answeredCalls(before, input.results).map(responseToolOutput);
      try {
        r = await respond({
          model, store: true, ...(last ? { previous_response_id: last } : {}),
          ...functionTools(input.tools, responseFunction),
          ...(threshold ? compactionField(threshold) : {}),
          input: [
            ...results, ...opening,
            ...(user ? [{ role: 'user', content: inputParts(input.files, input.prompt) }] : []),
          ],
        }, report);
      } catch (e) {
        const identity = { provider: o.route ?? 'openai', model };
        const gone = last && refusedTurn(e) && await responseMissing(retrieveResponse(model), last, identity);
        if (gone) throw Object.assign(e as Error, { code: 'gone' });
        throw e;
      }
      pending.set(r.id, r.calls.map((x) => x.id)); if (pending.size > 200) pending.delete(pending.keys().next().value!);
      return {
        text: r.text, conversation: r.id, ...(r.tokens !== undefined ? { tokens: r.tokens } : {}),
        ...(r.calls.length ? { calls: r.calls } : {}), ...(r.compacted ? { compacted: true as const } : {}),
      };
    },
    /** #2275: a conversation the app has finished with is dropped, on the routes that keep it here */
    release(id) {
      talks.delete(id);
      planTalk.release(id);
    },
    async upload(file) {
      if (inline) return inline.upload(file);
      const { bytes, type } = await storable(file, o.convert);
      const extension = type === 'text/plain' && isStorableWorkbook(file.name) ? '.txt' : '';
      const name = `${file.name.replace(/[\\/]/g, '_')}${extension}`;
      if (o.api === 'chat' && type === 'text/plain') {
        const id = `local_${++localN}_${Date.now().toString(36)}`;
        local.set(id, { name, text: new TextDecoder().decode(bytes) });
        return id;
      }
      const form = new FormData(); form.set('purpose', 'user_data'); form.set('file', new Blob([bytes as BlobPart], { type }), name);
      const res = await request('/files', { method: 'POST', body: form }, { skipBody: noFileStore });
      if (res.status === 404 && o.api === 'chat') throw new Error(`${SERVICE} has no file store, so only text documents can be read, not ${file.name}`);
      const r = parseReply<{ id?: string }>(res);
      if (!r.id) throw new Error(`${SERVICE} kept no id for ${file.name}`);
      return r.id;
    },
    async remove(fileId) {
      if (inline) return inline.remove(fileId);
      if (local.delete(fileId) || fileId.startsWith('local_')) return;
      const path = `/files/${encodeURIComponent(fileId)}`;
      const remove = async () => {
        const r = await request(path, { method: 'DELETE' }, { skipBody: (status) => status === 404 });
        if (!r.ok) {
          if (r.status !== 404) throw r.failure;
          return;
        }
        readJsonBody(r.text, r.secrets, { status: r.status, statusText: r.statusText ?? '' });
      };
      await confirmFileDeletion(fileId, remove, async () => parseReply(await request(path)),
        (error) => error instanceof ModelError && error.status === 404,
        { provider: o.route ?? 'openai', tries: maxRetries, firstMs: retryFirstMs(o.retryMs) });
    },
    async list() {
      if (inline) return inline.list();
      const out = [...local.entries()].map(([id, f]) => ({ id, name: f.name }));
      for (let after = ''; ;) {
        const path = `/files?purpose=user_data&limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`;
        const res = await request(path, undefined, { skipBody: noFileStore });
        if (res.status === 404 && o.api === 'chat') return out;                 // a server with no file store: only the text kept here
        const r = parseReply<ListedFiles>(res);
        for (const f of r.data ?? []) { if (f.purpose && f.purpose !== 'user_data') continue; out.push({ id: f.id, name: f.filename }); }
        const last = r.last_id ?? r.data?.at(-1)?.id;
        if (!r.has_more || !last || last === after) return out;               // a server that does not page sends everything at once
        after = last;
      }
    },
  };
}

type ListedFiles = {
  data?: { id: string; filename: string; purpose?: string }[];
  has_more?: boolean;
  last_id?: string;
};
/** what the Responses API sends back, as much of it as this connector reads */
type ChatReply = {
  choices?: {
    message?: ChatMessage & { refusal?: string | null }; finish_reason?: string; content_filter_results?: unknown;
  }[];
  /** Azure: what its content filter found in the prompt, the only detail when the reply holds no choice */
  prompt_filter_results?: unknown;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
};

function answeredCalls(ids: string[], results: ToolResult[] | undefined) {
  return ids.map((id) => {
    const result = results?.find((entry) => entry.id === id);
    return { id, text: result ? toolResultText(result) || NO_RESULT : NO_RESULT };
  });
}

function functionTools<T>(tools: ToolSpec[] | undefined, encode: (tool: ToolSpec) => T) {
  return tools ? { tools: tools.map(encode), tool_choice: hasMemoryTool(tools) ? 'auto' : 'required' } : {};
}

function chatFunction({ name, description, parameters }: ToolSpec) {
  return { type: 'function', function: { name, description, parameters } };
}

function responseFunction({ name, description, parameters }: ToolSpec) {
  return { type: 'function', name, description, parameters, strict: false };
}

function responseToolOutput({ id, text }: { id: string; text: string }) {
  return { type: 'function_call_output', call_id: id, output: text };
}

/** a chat completions message, as kept for a conversation and resent */
type ChatMessage = { role: string; content: unknown; tool_calls?: { id: string; type?: string; function?: { name?: string; arguments?: string } }[]; tool_call_id?: string };

