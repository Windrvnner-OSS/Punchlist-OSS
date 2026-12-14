import { copiedFields, expected } from '../domain/errors';
import { busy, retryDelayMs, shouldRetry, unreachableError } from './requestRetry';

export interface ModelErrorFields {
  code?: string;
  upload?: true;
  status?: number;
  retryAfterMs?: number;
  providerCode?: string;
  reason?: 'quota';
  retryable?: boolean;
  text?: string;
}

export class ModelError extends Error {
  declare readonly code?: string;
  declare readonly upload?: true;
  declare readonly status?: number;
  declare readonly retryAfterMs?: number;
  declare readonly providerCode?: string;
  declare readonly reason?: 'quota';
  declare readonly retryable?: boolean;
  declare readonly text?: string;

  constructor(message: string, cause: unknown, fields: ModelErrorFields = {}) {
    super(message, { cause });
    Object.assign(this, copiedFields(cause), fields);
  }
}

/**
 * Whether sending less would help. Providers word a length refusal differently, so the wording is matched
 * loosely ("prompt is too long", "maximum context length", "input token count … exceeds"), and only on a status that
 * refuses a request (400, 413, 422). A 413 (the request is too large) counts whatever its body says, since a proxy may
 * answer it with a page of its own, except on an upload, where it is about the file. North documents no code for it, so
 * its wording is a guess.
 *
 * Not counted: a field too long (a tool's description, a name), a rate limit in tokens per minute, and a limit on the
 * reply, which is the control file's to fix. A refusal may name the input and the reply limit together: where it gives
 * the input's size and the model's context, it counts only when the input alone takes more than half the context;
 * without those numbers, it counts unless it names the reply limit and not the input.
 */
export function saysTooLong(status: number | undefined, message: string, upload = false): boolean {
  if (upload) return false;
  if (status === 413) return true;
  if (status !== 400 && status !== 422) return false;
  const length = /prompt is too long|input is too long|context.?(length|window|limit)/i;
  const many = /too many (input |prompt )?tokens/i;
  const tokens = /maximum context|input token count|inputs.? tokens|inputs.? must have less than/i;
  const exceeds = /exceeds? .{0,60}(context|input tokens|prompt|maximum number of tokens|token limit)/i;
  const large = /request (entity )?too large/i;
  if (![length, many, tokens, exceeds, large].some((pattern) => pattern.test(message))) return false;
  const field = /string too long|name too long|\btools?\b.{0,40}description|description.{0,40}\btools?\b/i;
  if (field.test(message) || /per (minute|second|hour|day)|rate.?limit/i.test(message)) return false;
  const output = /max_tokens|max_completion_tokens|max_new_tokens|max_output_tokens|output tokens|in the completion/i;
  if (!output.test(message)) return true;
  const n = (x: string | undefined) => (x ? Number(x.replace(/,/g, '')) : undefined);
  // A sum names input + reply > context.
  const sum = /(\d[\d,]*)\s*\+\s*\d[\d,]*\s*>\s*(\d[\d,]*)/.exec(message);
  const inputSize = /(\d[\d,]*)\s*(?:input tokens|`?inputs`? tokens|in the messages|tokens? in the (?:prompt|input))/i;
  const input = n(sum?.[1] ?? inputSize.exec(message)?.[1]);
  const contextSize = /context (?:length|window|limit)\D{0,12}(\d[\d,]*)|must be <= (\d[\d,]*)/i;
  const context = n(sum?.[2] ?? contextSize.exec(message)?.slice(1).find(Boolean));
  if (input !== undefined && context) return input > context / 2;
  return /\binput\b|messages|prompt/i.test(message);
}

export const cutOff = (message: string, text?: string): ModelError =>
  new ModelError(message, undefined, { code: 'cutoff', ...(text ? { text } : {}) });

export const tooLong = (message: string, status?: number): ModelError =>
  new ModelError(message, message, { code: 'toolong', status });

type Provider = 'claude' | 'openai' | 'chatgpt' | 'north' | 'bedrock' | 'vertex';
interface Refusal {
  provider: Provider;
  status?: number;
  headers?: Headers;
  providerCode?: string;
  text: string;
  upload?: boolean;
  cause?: unknown;
}

// Only explicit spend or usage cap codes qualify. A throughput quota is not a spend cap.
const CAP_CODES: Partial<Record<Provider, ReadonlySet<string>>> = {
  claude: new Set([
    'contract_spend_limit_reached',
    'enforced_spend_limit_reached',
    'linked_organization_spend_limit_reached',
  ]),
  openai: new Set([
    'insufficient_quota',
    'credit_balance_exhausted',
    'project_spend_limit_exceeded',
    'organization_spend_limit_exceeded',
    'api_key_spend_limit_exceeded',
    'organization_usage_limit_exceeded',
  ]),
  chatgpt: new Set(['subscription_sharing_usage_limit_exceeded']),
};

/**
 * The rate-limits page: a usage limit the organization or its workspace set itself is a 400 `invalid_request_error`
 * with no code, and a message that starts with one of these.
 */
const SELF_SET_LIMITS = [
  'You have reached your specified API usage limits',
  'You have reached your specified workspace API usage limits',
];

export function quotaFailure(provider: Provider, status: number | undefined, providerCode: string | undefined,
  text: string): ModelError | undefined {
  if (provider === 'claude' && status === 400 && SELF_SET_LIMITS.some((start) => text.includes(start))) {
    return unreachableError(text, text, { status, providerCode, reason: 'quota', retryable: false });
  }
  if ((status !== 402 && status !== 429) || !providerCode || !CAP_CODES[provider]?.has(providerCode)) return undefined;
  return unreachableError(text, text, { status, providerCode, reason: 'quota', retryable: false });
}

interface ErrorEnvelope {
  error?: {
    code?: string | null;
    message?: string;
    param?: string | null;
    details?: { error_code?: string };
  };
}

/** A refusal without a structured error still keeps its response text. */
export function errorEnvelope(text: string): ErrorEnvelope['error'] {
  try {
    const error = (JSON.parse(text) as ErrorEnvelope | null)?.error;
    if (!error) return undefined;
    return {
      message: typeof error.message === 'string' ? error.message : undefined,
      code: typeof error.code === 'string' ? error.code : undefined,
      param: typeof error.param === 'string' ? error.param : undefined,
      details: { error_code: typeof error.details?.error_code === 'string' ? error.details.error_code : undefined },
    };
  } catch (error) {
    expected(error, SyntaxError);
    return undefined;
  }
}

/** D3: Only a non-retryable ask refusal without a more specific code stops the checklist. */
export function isGenericRefusal(error: unknown): error is ModelError {
  return error instanceof ModelError && error.retryable === false && error.code === undefined && !error.upload;
}

/** how long Bedrock says to wait for a Marketplace subscription that is still being created */
export const MARKETPLACE_WAIT_MS = 15 * 60_000;

/** Classify at the connector edge, before the outer quiet retry sees the error. */
export function classify({ provider, status, headers = new Headers(), providerCode, text, upload, cause = text }:
  Refusal): ModelError | undefined {
  if (status === 401 || (status !== undefined && status >= 200 && status < 300)) return undefined;
  const quota = quotaFailure(provider, status, providerCode, text);
  if (quota) return quota;
  const fields = { status, providerCode };
  const contextCode = (provider === 'openai' || provider === 'chatgpt') && providerCode === 'context_length_exceeded';
  if (!upload && (contextCode || saysTooLong(status, text))) {
    return new ModelError(text, cause, { ...fields, code: 'toolong', retryable: false });
  }
  // Azure OpenAI: a prompt the content filter blocks is an HTTP 400 with `code: "content_filter"`, a refusal of that
  // one prompt (like a declined reply), not of every later request
  if (status === 400 && providerCode === 'content_filter' && !upload) {
    return new ModelError(text, cause, { ...fields, code: 'declined', retryable: false });
  }
  // Bedrock's common-errors page lists `ThrottlingException` as HTTP 400 (the InvokeModel page says 429): both retry
  if (provider === 'bedrock' && status === 400 && providerCode === 'ThrottlingException') {
    return unreachableError(text, cause, { ...fields, retryAfterMs: retryDelayMs(headers) });
  }
  // Bedrock's troubleshooting page: HTTP 403 `MPAgreementBeingCreated` is a Marketplace subscription still being
  // processed, "Try again after 15 minutes". Its other 403 rows name no error type, so none is matched.
  if (provider === 'bedrock' && status === 403 && providerCode === 'MPAgreementBeingCreated') {
    return unreachableError(text, cause, { ...fields, retryAfterMs: MARKETPLACE_WAIT_MS });
  }
  if (status !== 400 && status !== 403 && status !== 413 && (!upload || busy(status)) && shouldRetry(status, headers)) {
    return unreachableError(text, cause, { ...fields, retryAfterMs: retryDelayMs(headers) });
  }
  return new ModelError(text, cause, { ...fields, retryable: false, ...(upload ? { upload: true } : {}) });
}
