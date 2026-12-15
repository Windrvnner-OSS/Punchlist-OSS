/**
 * A model service on Claude, through the Anthropic API. It fills the same six calls as the other connectors
 * (src/backend/service.ts), so the backend runs on it unchanged, and nothing above this file depends on which service
 * is used. The opt-in live tests use this connector.
 *
 * This connector uploads documents through the Files API. Files stay there between runs, and another PC using the same
 * key can list and reuse them. The API reads PDFs and plain text, so LibreOffice converts spreadsheets on the way in.
 *
 * The key is given by the caller and never written anywhere. Each tier goes to its own model (`models`); the
 * live tests alone send every tier to the fast model (liveModels in src/backend/model.ts).
 */
import { openTalk } from './talkStore';
import { chained, withoutSecrets } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import Anthropic, { toFile, type Middleware } from '@anthropic-ai/sdk';
import {
  NO_RESULT, withJoinedShared, type ConverseInput, type ModelService, type ReportUse, type ToolResult, type ToolSpec,
} from './service';
import { currentStopSignal, type SignInToken } from './signInToken';
import { stopCut, untilStopped } from './stopped';
import type { Converter } from './convert';
import { SERVICE, control } from '../control';
import { classify, errorEnvelope, ModelError, quotaFailure } from './modelError';
import { modelLimits } from './claudeLimits';
import { cutOff, limitsOf } from './limits';
import { reportBusyResponse } from './modelGate';
import {
  confirmFileDeletion, readBytesUntilAborted, readDiagnosticText, readJsonBody, requestAborted, retrying,
  retryDelayMs, retryDroppedRequest, shouldRetry, unreachableError, unreadBody,
} from './requestRetry';
import { requestSecrets, withClaudeRetryNotes } from './claudeRetryNotes';
import { isEventStream, readStreamFailure, redactedLogger } from './claudeStream';
import { type TierEfforts, withEffort } from './modelEffort';
import { noteRequestRetry } from './requestDiagnostics';
import { providerStopped } from './providerStopped';
import { directWorkbookReader, storable } from './modelDocuments';
import { anthropicFormat, type ReplySchema } from './replySchema';
import {
  billedTokens, compactionBlocks, compactionFields, didCompact, heldTokens, seededMessages, withCompaction,
  withPrompt, type Compaction,
} from './claudeCompaction';

interface ClaudeOptions {
  /** the API key, or where the person's signed-in key comes from (src/backend/signInToken.ts): calls wait while there is none */
  key: string | SignInToken;
  /** the caller-supplied model for each tier */
  models: { fast: string; standard: string; thorough: string };
  /** the reasoning effort for each tier's model (`output_config.effort`); blank sends none */
  efforts?: TierEfforts;
  /** who whoami() names; without it whoami() fails and the PC's signed-in user is used (src/backend/session.ts) */
  who?: string;
  /** stop with an error after this many calls to complete(), as a guard on spend in tests */
  maxCalls?: number;
  /** one request's deadline, including its reply (control: timings.modelCall) */
  timeoutMs?: number;
  /** LibreOffice, for reading a spreadsheet as text; without it a spreadsheet cannot be uploaded */
  convert?: Converter;
  /** for tests: stands in for the network */
  fetch?: typeof fetch;
  /** retries on a busy or failing API (the SDK's own backoff); 2 unless set */
  maxRetries?: number;
  /** A cloud route using the Claude Messages shape, with provider-specific auth and inline documents. */
  transport?: {
    messages(input: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>;
    parts(ids: string[] | undefined): (Anthropic.DocumentBlockParam | Anthropic.TextBlockParam)[];
    checkSignIn(): Promise<void>;
  } & Pick<ModelService, 'upload' | 'remove' | 'list' | 'prepareWorkbook' | 'compaction'>;
}

// Decision: a refused credential waits for replacement, without losing the provider diagnostic if the wait ends.
async function replacementKey(
  source: SignInToken, refusedKey: string, refusal: InstanceType<typeof Anthropic.AuthenticationError>,
) {
  try {
    return await source.get();
  } catch (error) {
    const diagnostic = withoutSecrets(refusal.message, [refusedKey]);
    throw chained(diagnostic, error);
  }
}

/** What the calls cost, for the usage log and for the person who pays. `uploaded` is what this service put in the store and has not removed. */
interface ClaudeUse {
  calls: number;
  input: number;
  output: number;
  byModel: Record<string, number>;
  uploaded: string[];
  /** Each call's question line, files and reply (the last 200), for reading a failure. */
  log: { ask: string; files: string[]; reply: string }[];
}

/** a failure the app shows as "cannot be reached, retrying" rather than as one answer that failed */
const unreachable = (e: unknown) => unreachableError(`${SERVICE} could not be reached`, e);

/**
 * The request's end, holding the error as `original` and not as a `cause`: the SDK inspects causes for fetch failures
 * and kicks off its own retry. `failed` below reads `original` back and keeps it as the cause of the unreachable error.
 */
const requestEnded = (original: unknown) => new RequestEnded(original);

/** The SDK propagates middleware errors of this type immediately, leaving its HTTP retry rules in place. */
class RequestEnded extends Error {
  constructor(readonly original: unknown) {
    super('The request ended.');
  }
}

/** The stream helper rewraps every error that is not the SDK's own, keeping the original as its cause. */
function unwrapped(error: unknown): unknown {
  const original = error instanceof Anthropic.AnthropicError ? error.cause : undefined;
  return original instanceof RequestEnded ? original : error;
}

/** A failure that the middleware or the stream reader has already read: the caller needs no further reading. */
function alreadyClassified(error: unknown, secrets: string[]): ModelError | undefined {
  if (error instanceof RequestEnded) {
    return error.original instanceof ModelError ? error.original : unreachable(error.original);
  }
  return readStreamFailure(error, secrets);
}

/** Undici reports a lost response body as a terminated stream. */
const replyDropped = (error: unknown) => error instanceof TypeError && error.message === 'terminated';

function requestRetries(timeoutMs: number, maxRetries: number): Middleware {
  return withClaudeRetryNotes(async (request, next, { options }, signal) => {
    const method = request.method ?? 'GET';
    const inference = method === 'POST' && options?.path === '/v1/messages';
    try {
      const secrets = requestSecrets(request.headers);
      const received = await untilAbort(signal, async () => {
        const received = await next({ ...request, signal });
        const streaming = streamedBody(options?.body);
        // a stream goes to the SDK as it arrives; the SDK reads it, raises its errors and keeps the connection busy
        if (streaming && isEventStream(received)) return received;
        if (received.ok && (received.body || method === 'DELETE')) {
          return finishRead(received, secrets, method === 'DELETE', streaming, signal);
        }
        return received;
      });
      const response = await sdkReply(received, secrets, method === 'POST' && options?.path === '/v1/files', signal);
      if (shouldRetry(response.status, response.headers)) {
        reportBusyResponse(response.status, () => retryDelayMs(response.headers));
      }
      return response;
    } catch (error) {
      if (error instanceof RequestEnded) throw error;
      if (!signal.aborted && retryDroppedRequest(error, method, inference)) throw error;
      throw requestEnded(error);
    }
  }, maxRetries, timeoutMs);
}

/** A refused credential goes through the SDK's normal authentication error path, without an HTTP retry. */
function keepCredentialRefusal(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('x-should-retry', 'false');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Explicit caps and refusals do not go through the SDK's transport retry path. */
async function sdkReply(
  response: Response, secrets: string[], upload: boolean, signal: AbortSignal,
): Promise<Response> {
  const { status } = response;
  const directed = response.headers.get('x-should-retry') === 'true';
  if (status === 401 && directed) return keepCredentialRefusal(response);
  const inspectRefusal = (status === 400 || status === 403 || status === 413 || status === 422 || upload)
    && !response.ok && directed;
  if (status !== 429 && status !== 402 && !inspectRefusal) return response;
  const retryable = shouldRetry(status, response.headers);
  let raw: string;
  try {
    // A retryable status survives expiry of its optional diagnostic read (#1886).
    raw = retryable
      ? await readDiagnosticText(response, signal)
      : await untilAbort(signal, () => response.clone().text());
  } catch (error) {
    if (signal.aborted) throw error;
    // A received status still counts when reading the optional details fails (#1886).
    raw = withoutSecrets(unreadBody(error), secrets);
    if (!inspectRefusal) return new Response(raw, response);
  }
  const envelope = errorEnvelope(raw);
  const requestId = response.headers.get('request-id');
  const said = withoutSecrets(envelope?.message ?? raw, secrets);
  const text = requestId ? `${said} (request-id: ${requestId})` : said;
  const providerCode = envelope?.details?.error_code;
  const failure = quotaFailure('claude', status, providerCode, text);
  if (failure) throw requestEnded(failure);
  if (inspectRefusal) {
    const refusal = classify({ provider: 'claude', status, headers: response.headers, providerCode, text, upload });
    if (refusal && refusal.code !== 'unreachable') throw requestEnded(refusal);
  }
  return retryable ? new Response(raw, response) : response;
}

/** Read successful bodies inside the SDK attempt when they can be retried after a drop. The SDK can still parse
 * the complete response. */
async function finishRead(
  response: Response, secrets: string[], deleting: boolean, streaming: boolean, signal: AbortSignal,
): Promise<Response> {
  let body: Uint8Array<ArrayBuffer>;
  try {
    body = await readBytesUntilAborted(response, signal);
  } catch (error) {
    if (requestAborted(error)) throw error;
    const cause = error instanceof Error ? error : new Error(String(error));
    throw new Anthropic.APIConnectionError({ cause });
  }
  const text = new TextDecoder().decode(body);
  try {
    readJsonBody(text, secrets, deleting ? response : undefined);
    // a streamed request answered with a document (a proxy's) is refused with its text, which the SDK could not read
    if (streaming) {
      const said = withoutSecrets(text, secrets);
      throw new ModelError(said, said);
    }
  } catch (error) {
    throw requestEnded(error);
  }
  return new Response(body, response);
}

/** The request asked for a streamed reply. */
const streamedBody = (body: unknown): boolean => (body as { stream?: unknown } | null | undefined)?.stream === true;

/** Settle the attempt at its deadline even if the fetch has not reacted to its abort signal yet. */
function untilAbort<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    void run().then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

/** the text calls repeat, as the first block of a message, marked so that the service caches it up to here */
const sharedBlock = (shared?: string): Anthropic.TextBlockParam[] =>
  (shared ? [{ type: 'text', text: shared, cache_control: CACHE }] : []);
/** Put the #455 breakpoint at the end of repeated documents, before the varying question. */
function cacheLastDocument(docs: Anthropic.ContentBlockParam[], enabled?: boolean): Anthropic.ContentBlockParam[] {
  const last = docs.at(-1);
  if (!enabled || last?.type !== 'document') return docs;
  return [...docs.slice(0, -1), { ...last, cache_control: CACHE }];
}

/** A one-shot request sends shared text, documents, then the prompt. */
const oneShotRequest = (
  model: string,
  input: Parameters<ModelService['complete']>[0],
  docs: Anthropic.ContentBlockParam[],
  maxTokens: number,
): Anthropic.MessageCreateParamsNonStreaming => ({
  model,
  max_tokens: maxTokens,
  ...(input.system ? { system: input.system } : {}),
  ...(input.schema ? anthropicFormat(input.schema) : {}),
  messages: [{
    role: 'user',
    content: [
      ...sharedBlock(input.shared),
      ...cacheLastDocument(docs, input.cacheDocuments),
      { type: 'text', text: input.prompt },
    ],
  }],
});
/** Cut-off text belongs to the caller's recovery path, not to a completed turn. */
function checkStop(message: Anthropic.Message, text: string, maxTokens: number): void {
  const reason = message.stop_reason;
  const stoppedFor = (what: string, details?: unknown) =>
    providerStopped(what, `stop_reason: ${reason}`, { details });
  // the Messages reference: on `refusal`, read `stop_details`; its category and explanation are kept
  if (reason === 'refusal') throw new Error(stoppedFor(`${SERVICE} declined to answer this`, message.stop_details));
  if (reason === 'max_tokens') throw cutOff(stoppedFor(`${SERVICE}'s reply was cut off at ${maxTokens} tokens`), text);
  if (reason === 'model_context_window_exceeded') {
    throw cutOff(stoppedFor(`${SERVICE}'s reply was cut off at the context limit`), text);
  }
}

/** the SDK's error as the app says it, with the request id the provider asks to be quoted in support requests */
const apiErrorText = (e: InstanceType<typeof Anthropic.APIError>) =>
  `${SERVICE} said ${e.status ?? ''}: ${e.message}${e.requestID ? ` (request-id: ${e.requestID})` : ''}`;

/** the one cache breakpoint the Messages API takes (prompt caching) */
const CACHE = { type: 'ephemeral' } as const;

/** tool_choice `auto`: `any` and `tool` are a 400 on Opus 5.5 and Sonnet 5.5 (the define-tools page) */
const TOOL_CHOICE = { type: 'auto' } as const;

/** a listed model: its display name and its own limits (`max_tokens`, the most it replies with; `max_input_tokens`) */
type ListedModel = {
  name: string; limits: { output: number; input: number }; compacts: boolean; structured: boolean;
};

async function listedModels(
  client: Anthropic, learn: (id: string, limits: { output: number; input: number }) => void,
): Promise<Map<string, ListedModel>> {
  const models = new Map<string, ListedModel>();
  for await (const model of client.models.list()) {
    const listed = listedModelOf(model);
    models.set(model.id, listed);
    learn(model.id, listed.limits);
  }
  return models;
}

function listedModelOf(model: Anthropic.ModelInfo): ListedModel {
  const limits = limitsOf({ maxTokens: model.max_tokens, contextLength: model.max_input_tokens });
  // the model list says per model whether the compaction edit is taken; a model that takes none gets a 400 to it
  const compacts = model.capabilities?.context_management?.compact_20260112?.supported === true;
  // and whether the model takes `output_config.format` (the Models API: `capabilities.structured_outputs.supported`)
  const structured = model.capabilities?.structured_outputs?.supported === true;
  return { name: model.display_name || model.id, limits, compacts, structured };
}

export function claudeService(o: ClaudeOptions): ModelService & { use: ClaudeUse } {
  // one client per key: a new key from a sign-in makes a new client, and a refused key asks for a sign-in and waits
  // the client's timeout is the control file's, as on the other connectors; every reply is streamed, as the spec
  // advises for a large limits.outputTokens, and the timeout still bounds one request, reply included
  const timeout = o.timeoutMs ?? control.timings.modelCall;
  const maxRetries = o.maxRetries ?? control.limits.aiRetries;
  let client: Anthropic | null = null, clientKey = '';
  // A caller's stop ends the whole SDK call, including the SDK's own sleeps between attempts (#2009). The abandoned
  // attempt is refused by the middleware's deadline signal, so it sends nothing more. A DELETE is cleanup and is not
  // stopped (callSignal does the same for its request).
  const raceStop = <T,>(work: Promise<T>, stoppable: boolean) =>
    untilStopped(work, stoppable ? currentStopSignal() : undefined, (reason) => {
      throw stopCut(undefined, reason);
    });
  /** The SDK client for this key, made again when the key changes. */
  function clientFor(key: string): Anthropic {
    if (!client || key !== clientKey) {
      client = new Anthropic({
        apiKey: key, authToken: null, maxRetries, timeout, logger: redactedLogger([key]),
        middleware: [requestRetries(timeout, maxRetries)], ...(o.fetch ? { fetch: o.fetch } : {}),
      });
      clientKey = key;
    }
    return client;
  }
  async function call<T>(run: (c: Anthropic) => Promise<T>, stoppable = true, model?: string): Promise<T> {
    const source = o.key;
    let key = typeof source === 'string' ? source : await source.get();
    for (;;) {
      try {
        return await raceStop(run(clientFor(key)), stoppable);
      } catch (error) {
        if (typeof source === 'string' || !(error instanceof Anthropic.AuthenticationError)) throw error;
        noteRequestRetry(error, { provider: 'claude', model }, [key]);
        source.refused(key);
        key = await replacementKey(source, key, error);
      }
    }
  }
  // The direct service streams every reply (spec: long replies and long requests); the cloud transports answer whole.
  // The SDK does not retry a failure after the stream began, so it is asked again here, up to limits.aiRetries, as the
  // SDK does for a failure before the reply: a busy event, a lost body, a stream that ended early. Spent, it is
  // `unreachable`, which the app's own retry policy leaves alone.
  // A request with a beta (compaction) goes through the beta stream, which keeps the `usage.iterations` the plain one
  // drops.
  type Params = Anthropic.MessageCreateParamsNonStreaming;
  const streamed = (input: Params, betas?: string[]) => retrying<Anthropic.Message>(async () => {
    try {
      return { kind: 'done', value: await call((c) => (betas
        ? c.beta.messages.stream({ ...input, betas } as never).finalMessage()
        : c.messages.stream(input).finalMessage()) as Promise<Anthropic.Message>, true, input.model) };
    } catch (error) {
      const lost = readStreamFailure(unwrapped(error), [clientKey]);
      if (lost?.code !== 'unreachable') throw error;
      return { kind: 'busy', error: lost, secrets: [clientKey] };
    }
  }, { provider: 'claude', model: input.model, tries: maxRetries, firstMs: control.timings.aiRetryWait });
  /** `compaction`: the provider compacts the conversation itself; the cloud routes carry the beta in the body */
  const send = (input: Params, compaction?: Compaction) => {
    const body = compaction ? withCompaction(input, compaction) : input;
    if (o.transport) {
      return o.transport.messages(compaction ? { ...body, anthropic_beta: compaction.betas } as typeof body : body);
    }
    // the direct service sends the model's set effort in the documented field; a cloud transport sends none
    return streamed(withEffort(body, o, 'claude'), compaction?.betas);
  };
  const documents = (files?: string[]) => o.transport?.parts(files)
    ?? (files ?? []).map((id) => ({
      type: 'document', source: { type: 'file', file_id: id }, ...(names.has(id) ? { title: names.get(id) } : {}),
    }));
  const tiers = o.models;
  const use: ClaudeUse = { calls: 0, input: 0, output: 0, byModel: {}, uploaded: [], log: [] };

  function countUsage(usage: Anthropic.Usage | undefined, report?: ReportUse): number | undefined {
    // a block missing either count is not counted: the call shows as unreported rather than as a part of its cost
    if (typeof usage?.input_tokens !== 'number' || typeof usage.output_tokens !== 'number') return undefined;
    const billed = billedTokens(usage);
    use.input += billed.input;
    use.output += billed.output;
    report?.(billed);
    // what the conversation holds is the last message iteration's size
    return heldTokens(usage);
  }
  /** whether the compaction edit is sent for a model: the direct API says per model; a cloud route sends it for all */
  let compactable: Map<string, ListedModel> | undefined;
  async function compacts(model: string): Promise<boolean> {
    if (o.transport) return true;
    return (await listedModel(model))?.compacts === true;
  }
  const listedModel = async (model: string) => {
    compactable ??= await call((c) => listedModels(c, sizes.learn));
    const listed = compactable.get(model) ?? await retrievedModel(model);
    // an alias the list does not name is kept under its own name, so it is retrieved once
    if (listed && !compactable.has(model)) compactable.set(model, listed);
    return listed;
  };
  /** a model the list does not name by this id, as the Models API's retrieve gives it: it resolves an alias */
  async function retrievedModel(model: string): Promise<ListedModel | undefined> {
    const found = await call((c) => c.models.retrieve(model)).catch((error: unknown) => {
      noted(error, `retrieving ${model} to see whether it takes structured replies`);
    });
    return found ? listedModelOf(found) : undefined;
  }
  /** the reply schema goes only to a model the direct API lists as taking structured outputs */
  async function schemaFor(model: string, schema: ReplySchema): Promise<ReplySchema | undefined> {
    return (await listedModel(model))?.structured ? schema : undefined;
  }
  const names = new Map<string, string>();                                         // file id → its name, for the document's title
  type Talk = { system?: string; messages: Anthropic.MessageParam[] };
  // the conversations kept (converse)
  const talks = new Map<string, Talk>();
  let talkN = 0;
  // the model for a call: a tier's name (what the stand-in uses, and older tests) or a model's own id
  const pick = (m: string) => (m === 'fast' || m === 'standard' || m === 'thorough' ? tiers[m] : m);
  // an API error as the backend reads it: no connection at all, or a service too busy to answer (a rate limit, an
  // overload, a server error, still there after the SDK's own retries), is "unreachable", so the checks wait and try
  // again as they do when the service is away; anything else fails this one call
  // room for a reply, and for a request (control: limits.outputTokens, limits.inputTokens); a reply cut off at the one throws with
  // `code: 'cutoff'`, a request refused as longer than the other with `code: 'toolong'`, so the backend asks about less (limits.ts)
  const sizes = modelLimits(pick);
  const failed = (thrown: unknown, upload = false): never => {
    const e = unwrapped(thrown);
    const known = alreadyClassified(e, [clientKey]);
    if (known) throw known;
    if (e instanceof Anthropic.APIConnectionError || requestAborted(e) || replyDropped(e)) throw unreachable(e);
    if (e instanceof Anthropic.APIError) {
      const error = classify({
        provider: 'claude', status: e.status, headers: e.headers ?? undefined, providerCode: e.errorCode ?? undefined,
        text: apiErrorText(e), upload, cause: e,
      });
      throw error ?? new ModelError(e.message, e, { status: e.status });
    }
    throw e;
  };
  return {
    use,
    // the API compacts a long conversation itself (src/backend/claudeCompaction.ts); a cloud route says whether it does
    compaction: o.transport ? o.transport.compaction : 'server',
    prepareWorkbook: o.transport?.prepareWorkbook ?? directWorkbookReader(o.convert),
    // listing one model needs the key and runs nothing
    async checkSignIn() {
      try {
        if (o.transport) await o.transport.checkSignIn();
        else await call((c) => c.models.list({ limit: 1 }));
      } catch (e) { failed(e); }
    },
    outputLimit: (m) => sizes.forModel(m).output,
    inputLimit: (m) => sizes.forModel(m).input,
    async whoami() {
      if (!o.who) throw new Error(`${SERVICE} does not say who is signed in`);
      return { name: o.who };
    },
    async models() {
      const ids = [tiers.fast, tiers.standard, tiers.thorough];
      // Cloud transports have no direct Claude model-list endpoint.
      const listed = o.transport ? undefined : await call((c) => listedModels(c, sizes.learn)).catch(failed);
      const models = [...new Set(ids)].map((id) => ({ id, name: listed?.get(id)?.name ?? id }));
      return { models, default: tiers.standard, ...tiers };
    },
    async complete(input, report, recordPromptChars) {
      if (o.maxCalls !== undefined && use.calls >= o.maxCalls) throw Object.assign(new Error(`stopped at the limit of ${o.maxCalls} calls`), { code: 'maxcalls' });   // a guard on spend, never asked again
      const model = pick(input.model); use.calls++; use.byModel[model] = (use.byModel[model] ?? 0) + 1;
      const docs = documents(input.files);
      let r: Anthropic.Message;
      try {
        const requestInput = o.transport
          ? withJoinedShared({ ...input, cacheDocuments: false }, recordPromptChars)
          : input;
        // only a call that names a schema on the direct API waits for the model list: the others send at once
        const schema = input.schema && !o.transport ? await schemaFor(model, input.schema) : input.schema;
        r = await send(oneShotRequest(model, { ...requestInput, schema }, docs, sizes.forModel(model).output));
      } catch (e) { return failed(e); }
      countUsage(r.usage, report);
      const text = r.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
      use.log.push({ ask: input.prompt.split('\n').find((l) => /\?|Reply as JSON/.test(l))?.slice(0, 160) ?? input.prompt.slice(0, 160), files: (input.files ?? []).map((id) => names.get(id) ?? id), reply: text.slice(0, 1500) });
      if (use.log.length > 200) use.log.shift();
      checkStop(r, text, sizes.forModel(model).output);
      return text;
    },
    // The Anthropic API keeps no conversation, so this connector keeps each one itself, in memory, and resends it with
    // prompt caching on: the part sent before is read from the cache at about a tenth of the price. After a
    // restart the conversation is gone, and the app carries on in a new one told the earlier chat.
    async converse(request, report) {
      const input = o.transport ? { ...withJoinedShared(request), cacheDocuments: false } : request;
      if (o.maxCalls !== undefined && use.calls >= o.maxCalls) throw Object.assign(new Error(`stopped at the limit of ${o.maxCalls} calls`), { code: 'maxcalls' });   // a guard on spend, never asked again
      const newId = () => `talk_${++talkN}_${Date.now().toString(36)}`;
      const fresh = () => ({ system: input.system, messages: input.earlier ? seededMessages(input.earlier) : [] });
      const { id, talk: c } = openTalk(talks, input.conversation, SERVICE, fresh, newId);
      const model = pick(input.model); use.calls++; use.byModel[model] = (use.byModel[model] ?? 0) + 1;
      const docs = documents(input.files);
      const messages = conversationMessages(c.messages, docs, input);
      // every request carries the edit: the API refuses one that holds a compaction block without it
      const compaction = input.compactAt && await compacts(model) ? compactionFields(input.compactAt) : undefined;
      const tools = input.tools?.map(claudeTool);
      let r: Anthropic.Message;
      try {
        r = await send({
          model, max_tokens: sizes.forModel(model).output, ...(o.transport ? {} : { cache_control: CACHE }),
          ...(c.system ? { system: c.system } : {}), messages,
          ...(tools ? { tools, tool_choice: TOOL_CHOICE } : {}),
        }, compaction);
      } catch (e) { return failed(e); }
      const tokens = countUsage(r.usage, report);
      const text = r.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
      checkStop(r, text, sizes.forModel(model).output);
      const calls = r.content.flatMap((b) => (b.type === 'tool_use' ? [{ id: b.id, name: b.name, args: (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown> }] : []));
      const compactionKept = compactionBlocks(r.content);
      const reply = conversationReply(r.content);
      // the compaction block stands for earlier messages; keep the assistant turn only once the turn is whole
      c.messages = compactionKept.length ? [reply] : [...messages, reply];
      talks.set(id, c);
      return {
        text, conversation: id, ...(tokens !== undefined ? { tokens } : {}), ...(calls.length ? { calls } : {}),
        ...(compactionKept.length && didCompact(r.usage) ? { compacted: true as const } : {}),
      };
    },
    /** #2275: a conversation the app has finished with is dropped */
    release(id) {
      talks.delete(id);
    },
    async upload(file) {
      if (o.transport) return o.transport.upload(file);
      const { bytes, type } = await storable(file, o.convert);
      let id: string;
      // the store keeps only the last part of a name, and the document id at its front must survive
      try { const named = await toFile(bytes, file.name.replace(/[\\/]/g, '_'), { type }); id = (await call((c) => c.files.upload({ file: named }))).id; } catch (e) { return failed(e, true); }
      names.set(id, file.name); use.uploaded.push(id); return id;
    },
    async remove(fileId) {
      if (o.transport) return o.transport.remove(fileId);
      const remove = async () => {
        const { data, response } = await call((c) => c.files.delete(fileId).withResponse(), false)
          .catch((error) => failed(error));
        // The SDK returns null for a bodyless 204 (#2291).
        if (!data) readJsonBody('', [], response);
      };
      const lookup = () => call((c) => c.files.retrieveMetadata(fileId), false).catch((error) => failed(error));
      await confirmFileDeletion(fileId, remove, lookup,
        (error) => error instanceof ModelError && error.status === 404, {
          provider: 'claude', tries: maxRetries, firstMs: control.timings.aiRetryWait,
        });
      names.delete(fileId);
      use.uploaded = use.uploaded.filter((id) => id !== fileId);
    },
    async list() {
      if (o.transport) return o.transport.list();
      const out: { id: string; name: string }[] = [];
      try { await call(async (c) => { out.length = 0; for await (const f of c.files.list()) { out.push({ id: f.id, name: f.filename }); if (!names.has(f.id)) names.set(f.id, f.filename); } }); } catch (e) { return failed(e); }
      return out;
    },
  };
}

function claudeTool(tool: ToolSpec): Anthropic.ToolUnion {
  return tool.native ? { name: 'memory' as const, ...tool.native } : {
    name: tool.name, description: tool.description, input_schema: tool.parameters as Anthropic.Tool.InputSchema,
  };
}

function conversationMessages(
  messages: Anthropic.MessageParam[], docs: Anthropic.ContentBlockParam[], input: ConverseInput,
) {
  const before = messages.at(-1)?.content;
  const pending = Array.isArray(before) ? before.flatMap((block) => block.type === 'tool_use' ? [block.id] : []) : [];
  const answered = toolResultBlocks(pending, input.results);
  const content = [...answered, ...sharedBlock(input.shared), ...cacheLastDocument(docs, input.cacheDocuments)];
  if (input.prompt || !answered.length) content.push({ type: 'text', text: input.prompt });
  return withPrompt(messages, content);
}

// Messages requires the assistant blocks, including signed thinking, unchanged on the next tool turn.
function conversationReply(content: Anthropic.ContentBlock[]): Anthropic.MessageParam {
  const kept = content.filter((block: { type: string; content?: unknown }) =>
    block.type !== 'compaction' || block.content != null);
  return { role: 'assistant', content: kept.length ? kept : '(no reply)' };
}

/** the tool_result blocks answering the calls of the turn before: a tool that threw is marked `is_error` */
function toolResultBlocks(ids: string[], results: ToolResult[] | undefined): Anthropic.ToolResultBlockParam[] {
  return ids.map((id) => {
    const result = results?.find((x) => x.id === id);
    const flag = result?.failed || result?.isError ? { is_error: true } : {};
    return { type: 'tool_result', tool_use_id: id, content: result?.text || NO_RESULT, ...flag };
  });
}
