import { isUtf8 } from 'node:buffer';
import { inspect, types } from 'node:util';
import { secretSpellings, withoutSecrets } from '../domain/errors';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { recordTransportRetry, trackTransportDiagnostic } from './callTrace';

export interface RequestIdentity {
  provider?: string;
  model?: string;
}

type DiagnosticNode = { source: object; copy: object; native?: object };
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
  const native = nativeDiagnostic(value, graph.secrets);
  const copy: object = native ? Object.create(null) : diagnosticCopy(value, graph.secrets);
  graph.seen.set(value, copy);
  graph.pending.push({ source: value, copy, native });
  return copy;
}

function copyFields(node: DiagnosticNode, graph: CopyGraph, identity?: RequestIdentity): void {
  const { source, copy, native } = node;
  const keys = diagnosticKeys(source);
  if (native) addNativeState(copy, native, graph, keys);
  for (const key of keys) {
    if (native && isNativeField(source, key)) continue;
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

function diagnosticKeys(source: object): Set<string | symbol> {
  const keys = new Set(Reflect.ownKeys(source));
  for (const key of diagnosticFields) {
    if (key in source) keys.add(key);
  }
  return keys;
}

function addNativeState(copy: object, native: object, graph: CopyGraph, keys: Set<string | symbol>): void {
  let name = 'native';
  while (keys.has(name)) name += '_';
  Object.defineProperty(copy, name, { value: enqueueValue(native, graph), enumerable: true });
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

/** Decision: No error is thrown away. Snapshot native state before copying fields onto a plain record. */
function nativeDiagnostic(value: object, secrets: string[]): object | undefined {
  if (Array.isArray(value) || value instanceof Error || value instanceof DOMException || types.isDate(value)) {
    return undefined;
  }
  const type = Buffer.isBuffer(value) ? 'Buffer' : Object.prototype.toString.call(value).slice(8, -1);
  if (type === 'Object') return undefined;
  if (ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)) return binaryDiagnostic(value, type, secrets);
  // Keep collection members in the iterative graph, where their own credentials and cycles are handled.
  if (types.isMap(value)) return { type, entries: Array.from(Map.prototype.entries.call(value)) };
  if (types.isSet(value)) return { type, values: Array.from(Set.prototype.values.call(value)) };
  if (value instanceof URL) return { type, text: value.href };
  const text = inspect(value, { customInspect: false, depth: 0, maxArrayLength: null, maxStringLength: null });
  return { type, text };
}

/** Redact before displaying bytes as numbers or hex, where the credential would no longer match as text. */
function binaryDiagnostic(value: ArrayBufferView | ArrayBufferLike, type: string, secrets: string[]): object {
  const bytes = ArrayBuffer.isView(value)
    ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    : Buffer.from(value);
  const utf8 = isUtf8(bytes);
  const text = bytes.toString(utf8 ? 'utf8' : 'latin1');
  const clean = withoutSecrets(text, utf8 ? secrets : byteSecrets(secrets));
  if (type === 'Buffer' || type === 'Uint8Array' || clean !== text) {
    return utf8 ? { type, text: clean } : { type, hex: Buffer.from(clean, 'latin1').toString('hex') };
  }
  return { type, text: inspect(value, { customInspect: false, depth: 0, maxArrayLength: null }) };
}

function byteSecrets(secrets: string[]): string[] {
  return secretSpellings(secrets).map((shape) => Buffer.from(shape).toString('latin1'));
}

function isNativeField(source: object, key: PropertyKey): boolean {
  // Native JSON hooks may require internal slots. Indexed elements are already represented by the snapshot.
  return key === 'toJSON' || (ArrayBuffer.isView(source) && typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key));
}

/** Keep native error behavior and the subclass without calling a provider-specific constructor. */
function diagnosticCopy(value: object, secrets: string[]): object {
  const prototype: object | null = Object.getPrototypeOf(value);
  if (value instanceof DOMException) {
    return Object.setPrototypeOf(new DOMException(withoutSecrets(value.message, secrets),
      withoutSecrets(value.name, secrets)), prototype);
  }
  if (value instanceof Error) return Object.setPrototypeOf(new Error(), prototype);
  if (types.isDate(value)) return Object.setPrototypeOf(new Date(Date.prototype.getTime.call(value)), prototype);
  if (Array.isArray(value)) return Object.setPrototypeOf([], prototype);
  return Object.create(prototype);
}

/** A recovered failure never reaches the call's outer model-error tagging. Tag it before recording it. */
export function noteRequestRetry(error: unknown, identity: RequestIdentity, secrets: string[] = []): void {
  const diagnostic = typeof error === 'object' && error !== null ? error : new Error(errorText(error));
  const safe = redactedCause(diagnostic, secrets, identity);
  recordTransportRetry(safe);
  noted(safe, 'retrying a model request');
}

/** A 401 is enough to renew. Reading its diagnostic must not hold up the next attempt (#2039). */
export function noteRenewal(error: Error | Promise<Error>, identity: RequestIdentity, secrets?: string[]): void {
  const record = (cause: unknown) => noteRequestRetry(cause, identity, secrets);
  if (error instanceof Promise) trackTransportDiagnostic(error.then(record, record));
  else record(error);
}
