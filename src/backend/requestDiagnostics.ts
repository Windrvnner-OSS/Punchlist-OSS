import { copiedFields, withoutSecrets } from '../domain/errors';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';

export interface RequestIdentity {
  provider?: string;
  model?: string;
}

/** A transport error may echo credentials in any cause. Keep redacted text and classification, not raw fields. */
export function redactedCause(error: unknown, secrets: string[], ancestors = new Set<unknown>()): Error {
  ancestors.add(error);
  const cause = (error as { cause?: unknown } | null)?.cause;
  const nested = cause !== undefined && !ancestors.has(cause)
    ? { cause: redactedCause(cause, secrets, ancestors) } : undefined;
  const message = withoutSecrets(errorText(error), secrets);
  const clean = error instanceof AggregateError
    ? new AggregateError(error.errors.filter((entry) => !ancestors.has(entry))
      .map((entry) => redactedCause(entry, secrets, ancestors)), message, nested)
    : new Error(message, nested);
  ancestors.delete(error);
  for (const [key, value] of Object.entries(copiedFields(error))) {
    if (typeof value === 'string') Object.assign(clean, { [key]: withoutSecrets(value, secrets) });
    // Runtime errors can carry objects even where the known fields are typed as scalars.
    if (typeof value === 'number' || typeof value === 'boolean') Object.assign(clean, { [key]: value });
  }
  return clean;
}

/** A recovered failure never reaches the call's outer model-error tagging. Tag it before recording it. */
export function noteRequestRetry(error: unknown, { provider, model }: RequestIdentity, secrets: string[] = []): void {
  const tagged = Object.assign(redactedCause(error, secrets), {
    ...(provider !== undefined ? { provider: withoutSecrets(provider, secrets) } : {}),
    ...(model !== undefined ? { model: withoutSecrets(model, secrets) } : {}),
  });
  noted(tagged, 'retrying a model request');
}
