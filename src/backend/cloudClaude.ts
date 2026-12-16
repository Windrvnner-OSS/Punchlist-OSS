/** Claude Messages on Bedrock Runtime and Vertex publisher models. */
import { bedrockTakesStructuredOutput } from './bedrockStructuredOutput';
import { effortForModel, type TierEfforts } from './modelEffort';
import { expected, isKind, withoutSecrets } from '../domain/errors';
import { redactedCause } from './requestDiagnostics';
import aws4 from 'aws4';
import type Anthropic from '@anthropic-ai/sdk';
import { providerNamed, control } from '../control';
import { causeOf } from './aiFailure';
import { BEDROCK_ERROR_HEADER, type BedrockErrorFields, bedrockErrorType } from './bedrockError';
import { claudeService } from './claude';
import { documentText } from './documentData';
import type { Converter } from './convert';
import { type InlineDocument, inlineDocuments } from './inlineDocuments';
import { classify, ModelError } from './modelError';
import {
  busy, credentialRefused, permissionDenied, readDiagnosticText, readJsonBody, readTextUntilAborted,
  retryDelayMs, retryFirstMs, retrying, shouldRetry,
  retryDroppedRequest, unreachableError,
} from './requestRetry';
import { reportBusyResponse } from './modelGate';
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
  /** the reasoning effort for each tier's model, sent on Bedrock and Vertex AI; blank sends none */
  efforts?: TierEfforts;
  retryMs?: number;
  /** how a wait before a retry is made; a test hands in its own */
  sleep?: (ms: number) => Promise<void>;
}

/** the Bedrock beta that Opus 4.5 needs for `output_config.effort` (AWS InvokeModel reference) */
const EFFORT_BETA = 'effort-2025-11-24';
const VERSIONS = { bedrock: 'bedrock-2023-05-31', vertex: 'vertex-2023-10-16' };

function cloudMessage(o: CloudClaudeOptions, input: Anthropic.MessageCreateParamsNonStreaming) {
  const { model, output_config, ...payload } = input;
  // Vertex AI gets none: vercel/ai sends it there only on an opt-in (google-vertex-anthropic-provider.ts:305-308,
  // default-denied by the organization policy), and a Vertex-only setting is against the one-model-setting decision
  const supportsFormat = o.route.provider === 'bedrock' && bedrockTakesStructuredOutput(model);
  const { format, ...settings } = output_config ?? {};
  const effort = effortForModel(o.models, o.efforts, model);
  const outputConfig = {
    ...settings,
    ...(supportsFormat && format ? { format } : {}),
    ...(effort ? { effort } : {}),
  };
  const needsEffortBeta = effort && o.route.provider === 'bedrock' && /opus-4-5/.test(model);
  return request<Anthropic.Message>(o, model, {
    ...payload,
    ...(needsEffortBeta ? { anthropic_beta: [EFFORT_BETA] } : {}),
    ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
  });
}

export function cloudClaudeService(o: CloudClaudeOptions) {
  const documents = inlineDocuments(o.convert);
  const transport = {
    upload: documents.upload,
    prepareWorkbook: documents.prepareWorkbook,
    list: documents.list,
    remove: documents.remove,
    parts: (ids: string[] | undefined) => documents.parts(ids, documentPart),
    // Bedrock takes the beta in the InvokeModel body (AWS user guide, claude-messages-compaction); Google-managed
    // Claude on Google Cloud takes it in the `anthropic-beta` header of `:rawPredict` (Anthropic's beta headers page)
    compaction: 'server' as const,
    messages: (input: Anthropic.MessageCreateParamsNonStreaming) => cloudMessage(o, input),
    async checkSignIn() {
      // Both providers have token-count endpoints that authorize the caller without running inference.
      await request(o, o.probeModel || o.models.standard, { messages: [{ role: 'user', content: 'Hello' }] }, true);
    },
  };
  return {
    ...claudeService({ key: o.key, models: o.models, transport, provider: o.route.provider }),
    inlineTextBytes: (ids: readonly string[]) => documents.textSize(ids, inlineText),
  };
}

function inlineText(file: InlineDocument): string {
  return documentText(file.name, file.data);
}

function documentPart(file: InlineDocument):
  Anthropic.DocumentBlockParam | Anthropic.TextBlockParam {
  if (file.type !== 'application/pdf') {
    return { type: 'text', text: inlineText(file) };
  }
  return {
    type: 'document', title: file.name,
    source: { type: 'base64', media_type: 'application/pdf', data: file.data },
  };
}

/** the locations where Vertex's `count-tokens:rawPredict` is offered (Anthropic's Vertex page) */
const COUNT_TOKENS_LOCATIONS = new Set(['global', 'us', 'eu', 'asia-southeast1']);

/**
 * Decision: the sign-in check of a Vertex address in a location without `count-tokens:rawPredict` calls the `global`
 * endpoint, which the spec lists, so the check still authorizes the caller without running inference.
 */
export function countTokensRoot(address: string): string {
  const url = new URL(address);
  const region = /\/locations\/([\w-]+)\//.exec(url.pathname)?.[1];
  if (!region || COUNT_TOKENS_LOCATIONS.has(region)) return address;
  const host = url.host === `${region}-aiplatform.googleapis.com` ? 'aiplatform.googleapis.com' : url.host;
  return `${url.protocol}//${host}${url.pathname.replace(`/locations/${region}/`, '/locations/global/')}`;
}

function endpointAndBody(o: CloudClaudeOptions, model: string, payload: object, count: boolean) {
  const root = (count && o.route.provider === 'vertex' ? countTokensRoot(o.address) : o.address).replace(/\/$/, '');
  const version = VERSIONS[o.route.provider];
  const modelId = encodeURIComponent(model);
  if (o.route.provider === 'vertex') {
    const { anthropic_beta: betas, ...rest } = payload as { anthropic_beta?: string[] };
    const path = count ? 'count-tokens' : modelId;
    const body = JSON.stringify(count ? { ...rest, model } : { ...rest, anthropic_version: version });
    return { url: new URL(`${root}/${path}:rawPredict`), body, betas };
  }
  const messages = { ...payload, anthropic_version: version };
  const path = count ? 'count-tokens' : 'invoke';
  const body = count ? bedrockCountBody(messages) : messages;
  return { url: new URL(`${root}/model/${modelId}/${path}`), body: JSON.stringify(body) };
}

function bedrockCountBody(messages: object) {
  const body = Buffer.from(JSON.stringify({ ...messages, max_tokens: 1 })).toString('base64');
  return { input: { invokeModel: { body } } };
}

function authHeaders(route: Route, url: URL, body: string, credential: Credential, betas?: string[]): Headers {
  const headers = {
    'content-type': 'application/json', accept: 'application/json',
    ...(betas?.length ? { 'anthropic-beta': betas.join(',') } : {}),
  };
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
  secrets: string[], who: string,
) {
  const signal = callSignal(control.timings.modelCall);
  let reply: Response | undefined;
  let raw = '';
  let trouble: unknown;
  try {
    reply = await go(url, { method: 'POST', headers, body, redirect: 'error', signal });
    raw = await readCloudText(reply, provider, signal);
  } catch (error) {
    const mayReplay = !reply || (reply.ok && !count);
    if (signal.aborted || !mayReplay || !retryDroppedRequest(error, 'POST', !count)) {
      const ended = unreachableError(
        `${who} ${reply ? 'stopped answering' : 'could not be reached'}.`,
        redactedCause(error, secrets),
      );
      throw cutIfStopped(ended, signal);
    }
    reply = undefined;
    trouble = error;
  }
  return { reply, raw, trouble };
}

function hasRetryDiagnostic(reply: Response): boolean {
  return busy(reply.status) || (!reply.ok && shouldRetry(reply.status, reply.headers) &&
    !credentialRefused(reply.status) && !permissionDenied(reply.status));
}

/** A known refusal or retryable status survives an unreadable diagnostic (#1886). */
function readCloudText(reply: Response, provider: Route['provider'], signal: AbortSignal): Promise<string> {
  const { status } = reply;
  const authStatus = credentialRefused(status) || permissionDenied(status);
  // A Bedrock error type header already says what happened: the body is read for its words, but only for as long as
  // one retry wait, so a body that never ends cannot hide the status and the header from the sign-in check (#1886).
  if (authStatus && provider === 'bedrock' && reply.headers.has(BEDROCK_ERROR_HEADER)) {
    const unread = (error: unknown) => `(its text could not be read: ${causeOf(error)})`;
    return readDiagnosticText(reply, callSignal(control.timings.aiRetryWait), unread);
  }
  const headerRefuses = status === 400 && provider === 'bedrock' && bedrockAuthFailure(reply, undefined);
  if (authStatus || headerRefuses || hasRetryDiagnostic(reply)) {
    return readDiagnosticText(reply, signal, (error) => `(its text could not be read: ${causeOf(error)})`);
  }
  return readTextUntilAborted(reply, signal);
}

async function request<T>(o: CloudClaudeOptions, model: string, payload: object, count = false): Promise<T> {
  const { url, body, betas } = endpointAndBody(o, model, payload, count);
  const go = o.fetch ?? fetch;
  const who = providerNamed(o.route.provider);
  return retrying(async () => {
    const credential = await credentialFrom(o.key);
    const headers = authHeaders(o.route, url, body, credential, betas);
    const secrets = secretsOf(credential);
    const { reply, raw, trouble } = await readReply(go, url, headers, body, count, o.route.provider, secrets, who);
    if (!reply) {
      const error = unreachableError(`${who} could not be reached.`, trouble);
      return { kind: 'drop', error, secrets };
    }
    if (reply.ok) return { kind: 'done', value: readJsonBody<T>(raw, secrets) };
    // the Bedrock error type header and the body both say what went wrong: keep both
    const errorType = reply.headers.get(BEDROCK_ERROR_HEADER);
    const both = errorType && !raw.includes(errorType) ? [errorType, raw].filter(Boolean).join(': ') : raw;
    const said = withoutSecrets(both, secrets);
    const text = `${who} said ${reply.status}: ${said}`;
    if (refused(o.route.provider, reply, raw)) {
      o.key.refused(credential.token);
      const error = new ModelError(text, said, { status: reply.status });
      return { kind: 'renew', error, reset: true, secrets };
    }
    const envelope = errorEnvelope(raw);
    const providerCode = o.route.provider === 'bedrock'
      ? bedrockErrorCode(bedrockErrorType(reply.headers, envelope))
      : envelope?.error?.status;
    const error = classify({
      provider: o.route.provider, status: reply.status, headers: reply.headers,
      providerCode: typeof providerCode === 'string' ? providerCode : undefined, text, cause: said,
    });
    if (!error || !isKind(error, 'unreachable')) throw error ?? new ModelError(text, said, { status: reply.status });
    const exact = error.retryAfterMs !== undefined && retryDelayMs(reply.headers) === undefined;
    const after = exact ? error.retryAfterMs : retryDelayMs(reply.headers);
    if (shouldRetry(reply.status, reply.headers)) reportBusyResponse(reply.status, () => after);
    const exhausted = unreachableError(
      `${who} could not be reached.`, new Error(`HTTP ${reply.status}: ${said}`),
      { status: reply.status, providerCode: error.providerCode, retryAfterMs: after },
    );
    return { kind: 'busy', error: exhausted, after, exact, secrets };
  }, {
    provider: o.route.provider, model,
    tries: control.limits.aiRetries, firstMs: retryFirstMs(o.retryMs), wait: o.sleep,
  });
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

/** Bedrock error types can carry a namespace before the code or a suffix after it. */
function bedrockErrorCode(type: unknown): string | undefined {
  return typeof type === 'string' ? type.split(':', 1)[0].split('#').pop() : undefined;
}

type CloudError = BedrockErrorFields & {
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
  const code = bedrockErrorCode(bedrockErrorType(reply.headers, envelope, reply.status === 400));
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
