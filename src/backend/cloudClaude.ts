/** Claude Messages on Bedrock Runtime and Vertex publisher models. */
import { copiedFields, expected, withoutSecrets } from '../domain/errors';
import { errorText } from '../domain/result';
import aws4 from 'aws4';
import type Anthropic from '@anthropic-ai/sdk';
import { SERVICE, control } from '../control';
import { causeOf } from './aiFailure';
import { claudeService } from './claude';
import { documentText } from './documentData';
import type { Converter } from './convert';
import { type InlineDocument, inlineDocuments } from './inlineDocuments';
import { classify, ModelError } from './modelError';
import {
  busy, credentialRefused, dropBody, permissionDenied, readJsonBody, REQUEST_RETRY_FIRST_MS,
  retryDelayMs, retrying, shouldRetry,
  retryDroppedRequest, unreachableError,
} from './requestRetry';
import { modelGate } from './modelGate';
import { cutIfStopped } from './stopped';
import { callSignal, credentialFrom, type Credential, type SignInToken } from './signInToken';

type Route = { provider: 'bedrock'; region: string } | { provider: 'vertex' };

interface CloudClaudeOptions {
  route: Route;
  address: string;
  key: SignInToken;
  models: { fast: string; standard: string; thorough: string };
  convert?: Converter;
  fetch?: typeof fetch;
  probeModel?: string;
  retryMs?: number;
}

const VERSIONS = { bedrock: 'bedrock-2023-05-31', vertex: 'vertex-2023-10-16' };

export function cloudClaudeService(o: CloudClaudeOptions) {
  const documents = inlineDocuments(o.convert);
  const transport = {
    upload: documents.upload,
    list: documents.list,
    remove: documents.remove,
    parts: (ids: string[] | undefined) => documents.parts(ids, documentPart),
    messages: (input: Anthropic.MessageCreateParamsNonStreaming) => {
      const { model, ...payload } = input;
      return request<Anthropic.Message>(o, model, payload);
    },
    async checkSignIn() {
      // Both providers have token-count endpoints that authorize the caller without running inference.
      await request(o, o.probeModel || o.models.standard, { messages: [{ role: 'user', content: 'Hello' }] }, true);
    },
  };
  return claudeService({ key: o.key, models: o.models, transport });
}

function documentPart(file: InlineDocument):
  Anthropic.DocumentBlockParam | Anthropic.TextBlockParam {
  if (file.type !== 'application/pdf') {
    return { type: 'text', text: documentText(file.name, file.data, file.transcript) };
  }
  return {
    type: 'document', title: file.name,
    source: { type: 'base64', media_type: 'application/pdf', data: file.data },
  };
}

function endpointAndBody(o: CloudClaudeOptions, model: string, payload: object, count: boolean) {
  const root = o.address.replace(/\/$/, '');
  const version = VERSIONS[o.route.provider];
  const modelId = encodeURIComponent(model);
  const messages = { ...payload, anthropic_version: version };
  if (o.route.provider === 'vertex') {
    const path = count ? 'count-tokens' : modelId;
    const body = JSON.stringify(count ? { ...payload, model } : messages);
    return { url: new URL(`${root}/${path}:rawPredict`), body };
  }
  const path = count ? 'count-tokens' : 'invoke';
  const body = count ? bedrockCountBody(messages) : messages;
  return { url: new URL(`${root}/model/${modelId}/${path}`), body: JSON.stringify(body) };
}

function bedrockCountBody(messages: object) {
  const body = Buffer.from(JSON.stringify({ ...messages, max_tokens: 1 })).toString('base64');
  return { input: { invokeModel: { body } } };
}

function authHeaders(route: Route, url: URL, body: string, credential: Credential): Headers {
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (route.provider === 'bedrock' && credential.kind === 'sso') {
    const role = JSON.parse(credential.token) as aws4.Credentials;
    const signed = aws4.sign({
      host: url.host, path: url.pathname, method: 'POST', service: 'bedrock', region: route.region, headers, body,
    }, role);
    const signedHeaders = Object.entries(signed.headers ?? {}).map(([key, value]): [string, string] => [
      key, String(value),
    ]);
    return new Headers(signedHeaders);
  }
  const name = route.provider === 'vertex' && credential.kind === 'apiKey' ? 'x-goog-api-key' : 'authorization';
  const value = name === 'authorization' ? `Bearer ${credential.token}` : credential.token;
  return new Headers({ ...headers, [name]: value });
}

/** Read one response before the request loop decides whether to retry or renew credentials. */
async function readReply(
  go: typeof fetch, url: URL, headers: Headers, body: string, count: boolean, provider: Route['provider'],
  secrets: string[],
) {
  const signal = callSignal(control.timings.modelCall);
  let reply: Response | undefined;
  let raw = '';
  let trouble: unknown;
  try {
    reply = await go(url, { method: 'POST', headers, body, redirect: 'error', signal });
    if (busy(reply.status)) raw = await busyText(reply);
    else ({ text: raw, error: trouble } = await readCloudText(reply, provider));
  } catch (error) {
    const mayReplay = !reply || (reply.ok && !count);
    if (signal.aborted || !mayReplay || !retryDroppedRequest(error, 'POST', !count)) {
      const ended = unreachableError(
        `${SERVICE} ${reply ? 'stopped answering' : 'could not be reached'}.`,
        redactedCause(error, secrets),
      );
      throw cutIfStopped(ended, signal);
    }
    reply = undefined;
    trouble = error;
  }
  return { reply, raw, trouble };
}

/** A transport error may echo credentials in any cause. Keep only redacted text and classification. */
function redactedCause(error: unknown, secrets: string[]): Error {
  const root = redactedNode(error, secrets);
  const active = new Set([error]);
  const pending = [{ error, clean: root, links: transportLinks(error) }];
  while (pending.length > 0) {
    const frame = pending.at(-1)!;
    const link = frame.links.next();
    if (link.done) {
      active.delete(frame.error);
      pending.pop();
      continue;
    }
    const { error: inner, cause } = link.value;
    if (active.has(inner)) continue;
    const clean = redactedNode(inner, secrets);
    if (cause) Object.defineProperty(frame.clean, 'cause', { value: clean, writable: true, configurable: true });
    else if (frame.clean instanceof AggregateError) frame.clean.errors.push(clean);
    active.add(inner);
    pending.push({ error: inner, clean, links: transportLinks(inner) });
  }
  return root;
}

function* transportLinks(error: unknown): Generator<{ error: unknown; cause: boolean }> {
  const cause = (error as { cause?: unknown } | null | undefined)?.cause;
  if (cause !== undefined) yield { error: cause, cause: true };
  if (error instanceof AggregateError && Array.isArray(error.errors)) {
    for (const member of error.errors) yield { error: member, cause: false };
  }
}

function redactedNode(error: unknown, secrets: string[]): Error {
  const message = withoutSecrets(transportNodeText(error), secrets);
  const clean = error instanceof AggregateError ? new AggregateError([], message) : new Error(message);
  for (const [key, value] of Object.entries(copiedFields(error))) {
    if (typeof value === 'string') Object.assign(clean, { [key]: withoutSecrets(value, secrets) });
    // Runtime errors can carry objects even where the known fields are typed as scalars.
    if (typeof value === 'number' || typeof value === 'boolean') Object.assign(clean, { [key]: value });
  }
  return clean;
}

/** Render only this node. Its cause and aggregate members are sanitized separately. */
function transportNodeText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error !== 'object' || error === null) return errorText(error);
  const { cause: _cause, ...node } = error as { cause?: unknown };
  return errorText(node);
}

/** A response's text, and the error that stopped the optional text of a refusal from being read. */
async function readCloudText(
  reply: Response, provider: Route['provider'],
): Promise<{ text: string; error?: unknown }> {
  if (!credentialRefused(reply.status) && !permissionDenied(reply.status)) return { text: await reply.text() };
  // A Bedrock error type header takes precedence over the optional body (#1886, #1900).
  if (provider === 'bedrock' && reply.headers.has('x-amzn-errortype')) {
    dropBody(reply);
    return { text: '' };
  }
  // Keep the received status when the optional details cannot be read (#1886), and say why they could not.
  return reply.text().then((text) => ({ text }), (error: unknown) => ({ text: '', error }));
}

async function request<T>(o: CloudClaudeOptions, model: string, payload: object, count = false): Promise<T> {
  const { url, body } = endpointAndBody(o, model, payload, count);
  const go = o.fetch ?? fetch;
  return retrying(async () => {
    const credential = await credentialFrom(o.key);
    const headers = authHeaders(o.route, url, body, credential);
    const secrets = secretsOf(credential);
    const { reply, raw, trouble } = await readReply(go, url, headers, body, count, o.route.provider, secrets);
    const dropped = trouble === undefined ? undefined : withoutSecrets(causeOf(trouble), secrets);
    if (!reply) return { kind: 'drop', error: unreachableError(`${SERVICE} could not be reached.`, dropped) };
    if (reply.ok) return { kind: 'done', value: readJsonBody<T>(raw, secrets) };
    const unread = dropped === undefined ? '' : `(its text could not be read: ${dropped})`;
    const said = withoutSecrets(raw || (reply.headers.get('x-amzn-errortype') ?? '') || unread, secrets);
    const text = `${SERVICE} said ${reply.status}: ${said}`;
    if (refused(o.route.provider, reply, raw)) {
      o.key.refused(credential.token);
      const error = new ModelError(text, said, { status: reply.status });
      return { kind: 'renew', error, reset: true };
    }
    const envelope = errorEnvelope(raw);
    const providerCode = o.route.provider === 'bedrock'
      ? bedrockErrorCode(reply.headers.get('x-amzn-errortype') ?? envelope?.__type ?? envelope?.code)
      : envelope?.error?.status;
    const error = classify({
      provider: o.route.provider, status: reply.status, headers: reply.headers,
      providerCode: typeof providerCode === 'string' ? providerCode : undefined, text, cause: said,
    });
    if (error?.code !== 'unreachable') throw error ?? new ModelError(text, said, { status: reply.status });
    const after = retryDelayMs(reply.headers);
    if (reply.status !== 409 && busy(reply.status) && shouldRetry(reply.status, reply.headers)) {
      modelGate.throttled(after);
    }
    const exhausted = unreachableError(`${SERVICE} could not be reached.`, new Error(`HTTP ${reply.status}: ${said}`), {
      status: reply.status, providerCode: error.providerCode, retryAfterMs: after,
    });
    return { kind: 'busy', error: exhausted, after };
  }, { tries: control.limits.aiRetries, firstMs: o.retryMs ?? REQUEST_RETRY_FIRST_MS });
}

/** The secrets of a credential: its token and, for a signed-in role, each of the role's own values. */
function secretsOf(credential: Credential): string[] {
  let parts: unknown[] = [];
  try {
    parts = Object.values(JSON.parse(credential.token) as object);
  } catch (error) {
    // an API key is not JSON
    expected(error, SyntaxError);
  }
  return [credential.token, ...parts.filter((part): part is string => typeof part === 'string')].filter(Boolean);
}

/** A busy reply's text for the error, without waiting longer than a model call may take for a body that stalls. */
async function busyText(reply: Response): Promise<string> {
  const limit = AbortSignal.timeout(control.timings.modelCall);   // its timer never keeps the process open
  const stalled = new Promise<never>((_, reject) => {
    limit.addEventListener('abort', () => reject(limit.reason), { once: true });
  });
  try {
    return await Promise.race([reply.text(), stalled]);
  } catch (error) {
    return `(its text could not be read: ${causeOf(error)})`;
  } finally {
    dropBody(reply);
  }
}

/** Bedrock error types can carry a namespace before the code or a suffix after it. */
function bedrockErrorCode(type: unknown): string | undefined {
  return typeof type === 'string' ? type.split(':', 1)[0].split('#').pop() : undefined;
}

type CloudError = {
  code?: unknown;
  __type?: unknown;
  error?: { status?: unknown; details?: { reason?: unknown }[] };
};

const BEDROCK_AUTH_ERRORS = new Set([
  'ExpiredToken', 'ExpiredTokenException', 'UnrecognizedClient', 'UnrecognizedClientException',
  'InvalidClientTokenId', 'InvalidClientTokenIdException', 'InvalidSignatureException',
  'IncompleteSignature', 'IncompleteSignatureException', 'MissingAuthenticationToken',
  'MissingAuthenticationTokenException',
]);

function errorEnvelope(body: string): CloudError | undefined {
  try {
    return JSON.parse(body) as CloudError | undefined;
  } catch (error) {
    // a body that is not JSON has no error envelope; its text is kept in the error
    expected(error, SyntaxError);
    return undefined;
  }
}

function bedrockAuthFailure(reply: Response, envelope: CloudError | undefined): boolean {
  const bodyType = envelope?.__type ?? (reply.status === 400 ? envelope?.code : undefined);
  const reported = reply.headers.get('x-amzn-errortype') ?? bodyType;
  const code = bedrockErrorCode(reported);
  // An explicit permission denial is not a rejected credential, even on 401 (#1900).
  if (code === 'NotAuthorized' || code === 'AccessDeniedException') return false;
  return credentialRefused(reply.status) || (code !== undefined && BEDROCK_AUTH_ERRORS.has(code));
}

function vertexAuthFailure(reply: Response, error: CloudError['error']): boolean {
  if (error?.status === 'PERMISSION_DENIED') return false;
  if (credentialRefused(reply.status) || error?.status === 'UNAUTHENTICATED') return true;
  return Array.isArray(error?.details) && error.details.some((detail) => detail?.reason === 'API_KEY_INVALID');
}

function refused(provider: Route['provider'], reply: Response, body: string): boolean {
  if (reply.status !== 400 && !credentialRefused(reply.status) && !permissionDenied(reply.status)) return false;
  const envelope = errorEnvelope(body);
  return provider === 'bedrock' ? bedrockAuthFailure(reply, envelope) : vertexAuthFailure(reply, envelope?.error);
}
