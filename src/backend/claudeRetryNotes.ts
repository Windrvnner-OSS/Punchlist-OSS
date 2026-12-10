import type { Middleware, MiddlewareContext } from '@anthropic-ai/sdk';
import { ModelError } from './modelError';
import { noteRequestRetry } from './requestDiagnostics';
import { readDiagnosticText, shouldRetry } from './requestRetry';
import { callSignal } from './signInToken';

type SdkOptions = NonNullable<MiddlewareContext['options']>;
type SendAttempt = (...args: [...Parameters<Middleware>, AbortSignal]) => Promise<Response>;

export function requestSecrets(headers: HeadersInit | undefined): string[] {
  const requestHeaders = new Headers(headers);
  return [requestHeaders.get('x-api-key') ?? '', requestHeaders.get('authorization')?.slice(7) ?? ''];
}

function modelOf(options: SdkOptions): string | undefined {
  const model = (options.body as { model?: unknown } | null)?.model;
  return typeof model === 'string' ? model : undefined;
}

function replyFailure(response: Response, text: string): Error {
  return new ModelError(`HTTP ${response.status}: ${text}`, undefined, { status: response.status });
}

/** The SDK owns the budget and backoff. Confirm a retry when it invokes middleware again for the same request. */
export function withClaudeRetryNotes(send: SendAttempt, maxRetries: number, timeoutMs: number): Middleware {
  const pending = new WeakMap<SdkOptions, unknown>();
  return async (request, next, context) => {
    const { options } = context;
    const deadline = callSignal(timeoutMs, request.method ?? 'GET');
    const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
    if (!options) return send(request, next, context, signal);
    const secrets = requestSecrets(request.headers);
    if (pending.has(options)) {
      noteRequestRetry(pending.get(options), { provider: 'claude', model: modelOf(options) }, secrets);
      pending.delete(options);
    }
    const canRetry = Number(request.headers.get('x-stainless-retry-count')) < (options.maxRetries ?? maxRetries);
    try {
      const response = await send(request, next, context, signal);
      if (canRetry && !response.ok && shouldRetry(response.status, response.headers)) {
        const text = await readDiagnosticText(response, signal);
        pending.set(options, replyFailure(response, text));
        // The SDK awaits cancellation before retrying. Give it a body independent of the diagnostic stream.
        return new Response(text, response);
      }
      return response;
    } catch (error) {
      if (canRetry) pending.set(options, error);
      throw error;
    }
  };
}
