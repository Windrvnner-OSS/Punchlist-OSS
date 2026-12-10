import { withoutSecrets } from '../domain/errors';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';

export interface RequestIdentity {
  provider?: string;
  model?: string;
}

type DiagnosticNode = { source: object; copy: object };
type CopyGraph = {
  secrets: string[];
  seen: WeakMap<object, object>;
  pending: DiagnosticNode[];
};

const diagnosticFields = new Set<string | symbol>([
  'message', 'cause', 'errors', 'provider', 'model', 'name',
  'code', 'status', 'reason', 'stopCut', 'retryAfterMs', 'retryable', 'providerCode',
]);

/** Copy diagnostics without mutating the original failure or changing shared and circular causes. */
export function redactedCause<T>(error: T, secrets: string[], identity?: RequestIdentity): T;
export function redactedCause(error: unknown, secrets: string[], identity?: RequestIdentity): unknown {
  const graph: CopyGraph = { secrets, seen: new WeakMap(), pending: [] };
  const root = enqueueValue(error, graph);
  // Register shells before following any links, keeping both cycles and deep chains off the call stack.
  while (graph.pending.length > 0) {
    const node = graph.pending.pop()!;
    copyFields(node, graph, node.copy === root ? identity : undefined);
  }
  return root;
}

function enqueueValue(value: unknown, graph: CopyGraph): unknown {
  if (typeof value === 'string') return withoutSecrets(value, graph.secrets);
  if (typeof value !== 'object' || value === null) return value;
  const prior = graph.seen.get(value);
  if (prior !== undefined) return prior;
  const copy = diagnosticCopy(value, graph.secrets);
  graph.seen.set(value, copy);
  graph.pending.push({ source: value, copy });
  return copy;
}

function copyFields({ source, copy }: DiagnosticNode, graph: CopyGraph, identity?: RequestIdentity): void {
  const keys = new Set(Reflect.ownKeys(source));
  for (const key of diagnosticFields) {
    if (key in source) keys.add(key);
  }
  for (const key of keys) {
    // Install note tags separately so an original non-configurable tag cannot block the override.
    if (identityTag(identity, key) !== undefined) continue;
    const field = diagnosticField(source, key);
    if (!field) continue;
    if ('value' in field) field.value = enqueueValue(field.value, graph);
    Object.defineProperty(copy, diagnosticKey(key, graph.secrets, copy, keys), field);
  }
  for (const key of ['provider', 'model'] as const) {
    const tag = identityTag(identity, key);
    if (tag !== undefined) Object.defineProperty(copy, key, { value: withoutSecrets(tag, graph.secrets) });
  }
}

function identityTag(identity: RequestIdentity | undefined, key: PropertyKey): string | undefined {
  return key === 'provider' || key === 'model' ? identity?.[key] : undefined;
}

/** Reserve existing names so two redacted keys cannot overwrite each other's diagnostic fields. */
function diagnosticKey(
  key: string | symbol, secrets: string[], copy: object, keys: Set<string | symbol>,
): string | symbol {
  if (typeof key !== 'string' || diagnosticFields.has(key)) return key;
  const redacted = withoutSecrets(key, secrets);
  if (redacted === key) return key;
  let name = redacted;
  let index = 1;
  while (keys.has(name) || Object.hasOwn(copy, name)) name = `${redacted} (${index++})`;
  return name;
}

/** Read diagnostic getters on the original so the copy cannot recompute unredacted text. */
function diagnosticField(value: object, key: string | symbol): PropertyDescriptor | undefined {
  const own = Object.getOwnPropertyDescriptor(value, key);
  if (own && 'value' in own) return own;
  if (own?.enumerable || diagnosticFields.has(key)) {
    return { value: Reflect.get(value, key), enumerable: own?.enumerable, configurable: own?.configurable };
  }
  return own;
}

/** Keep native error behavior and the subclass without calling a provider-specific constructor. */
function diagnosticCopy(value: object, secrets: string[]): object {
  const prototype: object | null = Object.getPrototypeOf(value);
  if (value instanceof DOMException) {
    return Object.setPrototypeOf(new DOMException(withoutSecrets(value.message, secrets),
      withoutSecrets(value.name, secrets)), prototype);
  }
  if (value instanceof Error) return Object.setPrototypeOf(new Error(), prototype);
  if (value instanceof Date) return Object.setPrototypeOf(new Date(Date.prototype.getTime.call(value)), prototype);
  if (Array.isArray(value)) return Object.setPrototypeOf([], prototype);
  return Object.create(prototype);
}

/** A recovered failure never reaches the call's outer model-error tagging. Tag it before recording it. */
export function noteRequestRetry(error: unknown, identity: RequestIdentity, secrets: string[] = []): void {
  const diagnostic = typeof error === 'object' && error !== null ? error : new Error(errorText(error));
  noted(redactedCause(diagnostic, secrets, identity), 'retrying a model request');
}
