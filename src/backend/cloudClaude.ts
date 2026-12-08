/** Claude Messages on Bedrock Runtime and Vertex publisher models. */
import aws4 from 'aws4';
import { setTimeout as sleep } from 'node:timers/promises';
import type Anthropic from '@anthropic-ai/sdk';
import { SERVICE, control } from '../control';
import { causeOf } from './aiFailure';
import { claudeService } from './claude';
import { documentText } from './documentData';
import type { Converter } from './convert';
import { type InlineDocument, inlineDocuments } from './inlineDocuments';
import { saysTooLong, tooLong } from './limits';
import {
  busy, busyWait, credentialRefused, permissionDenied, REQUEST_RETRY_FIRST_MS, retryAfterMs, retryDroppedRequest,
} from './requestRetry';
import { modelGate } from './modelGate';
import { cutIfStopped, stopCut } from './stopped';
import { callSignal, credentialFrom, currentStopSignal, type Credential, type SignInToken } from './signInToken';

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
const unreachable = (message: string) => Object.assign(new Error(message), { code: 'unreachable' });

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
    if (!busy(reply.status)) ({ text: raw, error: trouble } = await readCloudText(reply, provider));
  } catch (error) {
    const mayReplay = !reply || (reply.ok && !count);
    if (signal.aborted || !mayReplay || !retryDroppedRequest(error, 'POST', !count)) {
      const ended = Object.assign(
        unreachable(`${SERVICE} ${reply ? 'stopped answering' : 'could not be reached'}.`),
        { cause: new Error(withoutSecrets(causeOf(error), secrets)) },
      );
      throw cutIfStopped(ended, signal);
    }
    reply = undefined;
    trouble = error;
  }
  return { reply, raw, trouble };
}

/** A response's text, and the error that stopped the optional text of a refusal from being read. */
async function readCloudText(
  reply: Response, provider: Route['provider'],
): Promise<{ text: string; error?: unknown }> {
  if (!credentialRefused(reply.status) && !permissionDenied(reply.status)) return { text: await reply.text() };
  // A Bedrock error type header takes precedence over the optional body (#1886, #1900).
  if (provider === 'bedrock' && reply.headers.has('x-amzn-errortype')) {
    void reply.body?.cancel().catch(() => undefined);
    return { text: '' };
  }
  // Keep the received status when the optional details cannot be read (#1886), and say why they could not.
  return reply.text().then((text) => ({ text }), (error: unknown) => ({ text: '', error }));
}

async function request<T>(o: CloudClaudeOptions, model: string, payload: object, count = false): Promise<T> {
  const { url, body } = endpointAndBody(o, model, payload, count);
  const go = o.fetch ?? fetch;
  for (let retries = 0; ; ) {
    const credential = await credentialFrom(o.key);
    const headers = authHeaders(o.route, url, body, credential);
    const secrets = secretsOf(credential);
    const { reply, raw, trouble } = await readReply(go, url, headers, body, count, o.route.provider, secrets);
    if (!reply || busy(reply.status)) {
      await waitForService(reply, retries, o.retryMs ?? REQUEST_RETRY_FIRST_MS, { secrets, trouble });
      retries++;
      continue;
    }
    if (reply.ok) return JSON.parse(raw) as T;
    if (refused(o.route.provider, reply, raw)) {
      o.key.refused(credential.token);
      retries = 0;
      continue;
    }
    // a Bedrock error type header stands for a body that was not read
    const unread = trouble === undefined ? '' : `(its text could not be read: ${causeOf(trouble)})`;
    const said = withoutSecrets(raw || (reply.headers.get('x-amzn-errortype') ?? '') || unread, secrets);
    if (saysTooLong(reply.status, raw)) throw tooLong(`${SERVICE} said the request is too long: ${said}`, reply.status);
    throw Object.assign(new Error(`${SERVICE} said ${reply.status}: ${said}`), { status: reply.status });
  }
}

/** The secrets of a credential: its token and, for a signed-in role, each of the role's own values. */
function secretsOf(credential: Credential): string[] {
  let parts: unknown[] = [];
  try { parts = Object.values(JSON.parse(credential.token) as object); } catch { /* an API key is not JSON */ }
  return [credential.token, ...parts.filter((part): part is string => typeof part === 'string')].filter(Boolean);
}

/** What a service said, with the credential removed in case the service echoed the request back. */
function withoutSecrets(text: string, secrets: string[]): string {
  // every stretch of the text that any secret covers, overlaps joined, becomes one mask
  const covered: [number, number][] = [];
  for (const secret of secrets) {
    for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + 1)) {
      covered.push([at, at + secret.length]);
    }
  }
  covered.sort((a, b) => a[0] - b[0]);
  let shown = '';
  let from = 0;
  for (const [start, end] of covered) {
    if (start > from) shown += text.slice(from, start);
    if (end > from) {
      if (start >= from) shown += '***';
      from = end;
    }
  }
  return shown + text.slice(from);
}

/** A busy reply's text for the error, without waiting longer than a model call may take for a body that stalls. */
async function busyText(reply: Response): Promise<string> {
  const limit = AbortSignal.timeout(control.timings.modelCall);   // its timer never keeps the process open
  const stalled = new Promise<string>((resolve) => limit.addEventListener('abort', () => resolve(''), { once: true }));
  try {
    return await Promise.race([reply.text(), stalled]);
  } catch (error) {
    return `(its text could not be read: ${causeOf(error)})`;
  } finally {
    void reply.body?.cancel().catch(() => undefined);
  }
}

interface Trouble { secrets: string[]; trouble: unknown }

async function waitForService(
  reply: Response | undefined, retries: number, retryMs: number, { secrets, trouble }: Trouble,
) {
  const delay = reply?.headers.get('retry-after');
  if (reply) modelGate.throttled(retryAfterMs(delay));
  if (retries >= control.limits.aiRetries) {
    // the last answer's own words, or the transport error, are kept as the cause (Decision: No error is thrown away)
    const said = reply ? await busyText(reply) : '';
    const dropped = trouble === undefined ? undefined : new Error(withoutSecrets(causeOf(trouble), secrets));
    const cause = reply ? new Error(`HTTP ${reply.status}: ${withoutSecrets(said, secrets)}`) : dropped;
    throw Object.assign(unreachable(`${SERVICE} could not be reached.`), cause === undefined ? {} : { cause });
  }
  void reply?.body?.cancel().catch(() => undefined);
  // a stop ends the wait, and the call with it, as the stop's cut (#2009)
  const stop = currentStopSignal();
  await sleep(busyWait(retries, retryMs, retryAfterMs(delay)), undefined, { signal: stop }).catch(() => undefined);
  if (stop?.aborted) throw stopCut(undefined, stop.reason);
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
  } catch {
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
