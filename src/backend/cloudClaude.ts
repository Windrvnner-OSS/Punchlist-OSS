/** Claude Messages on Bedrock Runtime and Vertex publisher models. */
import aws4 from 'aws4';
import { setTimeout as sleep } from 'node:timers/promises';
import type Anthropic from '@anthropic-ai/sdk';
import { SERVICE, control } from '../control';
import { claudeService } from './claude';
import { documentText } from './documentData';
import type { Converter } from './convert';
import { type InlineDocument, inlineDocuments } from './inlineDocuments';
import { saysTooLong, tooLong } from './limits';
import { retryDroppedRequest } from './requestRetry';
import { doubled } from './retry';
import { credentialFrom, type Credential, type SignInToken } from './signInToken';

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
  return claudeService({ key: o.key, models: o.models, routing: true, transport });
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

async function request<T>(o: CloudClaudeOptions, model: string, payload: object, count = false): Promise<T> {
  const { url, body } = endpointAndBody(o, model, payload, count);
  const go = o.fetch ?? fetch;
  for (let retries = 0; ; ) {
    const credential = await credentialFrom(o.key);
    const headers = authHeaders(o.route, url, body, credential);
    const reply = await go(url, {
      method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(control.timings.modelCall),
    }).catch((error: unknown) => {
      if (retryDroppedRequest(error, 'POST')) return undefined;
      throw unreachable(`${SERVICE} could not be reached.`);
    });
    // A failed connection can be retried before an inference request went out.
    if (!reply || busy(reply.status)) {
      await waitForService(reply, retries, o.retryMs ?? 1000);
      retries++;
      continue;
    }
    const raw = await reply.text().catch(() => { throw unreachable(`${SERVICE} stopped answering.`); });
    if (reply.ok) return JSON.parse(raw) as T;
    if (refused(o.route, reply, raw)) {
      o.key.refused(credential.token);
      retries = 0;
      continue;
    }
    if (saysTooLong(reply.status, raw)) throw tooLong(`${SERVICE} said the request is too long.`, reply.status);
    throw Object.assign(new Error(`${SERVICE} said ${reply.status}.`), { status: reply.status });
  }
}

const busy = (status: number) => status === 408 || status === 429 || status >= 500;

async function waitForService(reply: Response | undefined, retries: number, retryMs: number) {
  const delay = reply?.headers.get('retry-after');
  void reply?.body?.cancel().catch(() => undefined);
  if (retries >= control.limits.aiRetries) throw unreachable(`${SERVICE} could not be reached.`);
  await sleep(delay && +delay >= 0 ? Math.min(+delay * 1000, 60_000) : doubled(retryMs, retries));
}

type CloudError = {
  __type?: unknown;
  error?: { status?: unknown; details?: { reason?: unknown }[] };
};

const BEDROCK_AUTH_ERRORS = new Set([
  'ExpiredTokenException', 'UnrecognizedClientException', 'InvalidClientTokenId', 'InvalidSignatureException',
  'IncompleteSignature', 'IncompleteSignatureException',
  'MissingAuthenticationToken', 'MissingAuthenticationTokenException',
]);

function errorEnvelope(body: string): CloudError | undefined {
  try {
    return JSON.parse(body) as CloudError | undefined;
  } catch {
    return undefined;
  }
}

function bedrockAuthFailure(reply: Response, envelope: CloudError | undefined) {
  const reported = reply.headers.get('x-amzn-errortype') ?? envelope?.__type;
  const code = typeof reported === 'string' ? reported.split(':')[0].split('#').at(-1) : undefined;
  // #1739: An explicit IAM permission denial is not a rejected credential, even on a 401.
  if (code === 'NotAuthorized' || code === 'AccessDeniedException') return false;
  return reply.status === 401 || (code !== undefined && BEDROCK_AUTH_ERRORS.has(code));
}

function vertexAuthFailure(reply: Response, error: CloudError['error']) {
  if (error?.status === 'PERMISSION_DENIED') return false;
  if (reply.status === 401 || error?.status === 'UNAUTHENTICATED') return true;
  return Array.isArray(error?.details) && error.details.some((detail) => detail?.reason === 'API_KEY_INVALID');
}

function refused(route: Route, reply: Response, body: string): boolean {
  if (reply.status !== 400 && reply.status !== 401 && reply.status !== 403) return false;
  const envelope = errorEnvelope(body);
  return route.provider === 'bedrock' ? bedrockAuthFailure(reply, envelope) : vertexAuthFailure(reply, envelope?.error);
}
