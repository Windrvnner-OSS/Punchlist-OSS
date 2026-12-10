import { copiedFields, withoutSecrets } from '../domain/errors';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';

export interface RequestIdentity {
  provider?: string;
  model?: string;
}

/** A transport error may echo credentials in any cause. Keep only redacted text and classification. */
export function redactedCause(error: unknown, secrets: string[]): Error {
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

/** A recovered failure never reaches the call's outer model-error tagging. Tag it before recording it. */
export function noteRequestRetry(error: unknown, { provider, model }: RequestIdentity, secrets: string[] = []): void {
  const tagged = Object.assign(redactedCause(error, secrets), {
    ...(provider !== undefined ? { provider: withoutSecrets(provider, secrets) } : {}),
    ...(model !== undefined ? { model: withoutSecrets(model, secrets) } : {}),
  });
  noted(tagged, 'retrying a model request');
}
