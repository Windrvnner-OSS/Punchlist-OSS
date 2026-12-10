import type { Middleware, MiddlewareContext } from '@anthropic-ai/sdk';
import { ModelError } from './modelError';
import { noteRequestRetry } from './requestDiagnostics';
import { shouldRetry, unreadBody } from './requestRetry';

type SdkOptions = NonNullable<MiddlewareContext['options']>;

export function requestSecrets(headers: HeadersInit | undefined): string[] {
  const requestHeaders = new Headers(headers);
  return [requestHeaders.get('x-api-key') ?? '', requestHeaders.get('authorization')?.slice(7) ?? ''];
}

function modelOf(options: SdkOptions): string | undefined {
  const model = (options.body as { model?: unknown } | null)?.model;
  return typeof model === 'string' ? model : undefined;
}

async function replyFailure(response: Response): Promise<Error> {
  let text: string;
  try {
    text = await response.clone().text();
  } catch (error) {
    text = unreadBody(error);
  }
  return new ModelError(`HTTP ${response.status}: ${text}`, undefined, { status: response.status });
}

/** The SDK owns the budget and backoff. Confirm a retry when it invokes middleware again for the same request. */
export function withClaudeRetryNotes(send: Middleware, maxRetries: number): Middleware {
  const pending = new WeakMap<SdkOptions, unknown>();
  return async (request, next, context) => {
    const { options } = context;
    if (!options) return send(request, next, context);
    const secrets = requestSecrets(request.headers);
    if (pending.has(options)) {
      noteRequestRetry(pending.get(options), { provider: 'claude', model: modelOf(options) }, secrets);
      pending.delete(options);
    }
    const canRetry = Number(request.headers.get('x-stainless-retry-count')) < (options.maxRetries ?? maxRetries);
    try {
      const response = await send(request, next, context);
      if (canRetry && !response.ok && shouldRetry(response.status, response.headers)) {
        pending.set(options, await replyFailure(response));
      }
      return response;
    } catch (error) {
      if (canRetry) pending.set(options, error);
      throw error;
    }
  };
}
