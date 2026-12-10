import { chained, withoutSecrets } from '../domain/errors';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';

export interface RequestIdentity {
  provider?: string;
  model?: string;
}

/** Copy diagnostics without mutating the original failure or changing shared and circular causes. */
export function redactedCause<T>(error: T, secrets: string[]): T;
export function redactedCause(error: unknown, secrets: string[]): unknown {
  return redactValue(error, secrets, new WeakMap(), true);
}

const displayedFields = ['message', 'cause', 'errors', 'provider', 'model'] as const;

function redactValue(value: unknown, secrets: string[], seen: WeakMap<object, object>, inChain: boolean): unknown {
  if (typeof value === 'string') return withoutSecrets(value, secrets);
  if (typeof value !== 'object' || value === null) return value;
  const prior = seen.get(value);
  if (prior !== undefined) return prior;
  const copy = diagnosticCopy(value, secrets, inChain);
  if (copy === undefined) return value;
  seen.set(value, copy);
  const keys = new Set(Reflect.ownKeys(value));
  if (inChain) {
    for (const key of displayedFields) {
      if (key in value) keys.add(key);
    }
  }
  for (const key of keys) {
    const field = diagnosticField(value, key);
    if (!field) continue;
    if ('value' in field) {
      const member = inChain && (key === 'cause' || key === 'errors' || Array.isArray(value));
      field.value = redactValue(field.value, secrets, seen, member);
    }
    Object.defineProperty(copy, diagnosticKey(key, secrets, copy, keys), field);
  }
  return copy;
}

/** Reserve existing names so two redacted keys cannot overwrite each other's diagnostic fields. */
function diagnosticKey(
  key: string | symbol, secrets: string[], copy: object, keys: Set<string | symbol>,
): string | symbol {
  if (typeof key !== 'string' || displayedFields.some((field) => field === key)) return key;
  const redacted = withoutSecrets(key, secrets);
  if (redacted === key) return key;
  let name = redacted;
  let index = 1;
  while (keys.has(name) || Object.hasOwn(copy, name)) name = `${redacted} (${index++})`;
  return name;
}

/** Snapshot displayed getters on the original so they cannot recompute unredacted diagnostic text on the copy. */
function diagnosticField(value: object, key: PropertyKey): PropertyDescriptor | undefined {
  const own = Object.getOwnPropertyDescriptor(value, key);
  if (own && 'value' in own) return own;
  if (displayedFields.some((field) => field === key)) {
    return { value: Reflect.get(value, key), enumerable: own?.enumerable, configurable: own?.configurable };
  }
  return own;
}

/** Keep native error behavior and the subclass without calling a provider-specific constructor. */
function diagnosticCopy(value: object, secrets: string[], inChain: boolean): object | undefined {
  const prototype: object | null = Object.getPrototypeOf(value);
  if (value instanceof DOMException) {
    return Object.setPrototypeOf(new DOMException(withoutSecrets(value.message, secrets),
      withoutSecrets(value.name, secrets)), prototype);
  }
  if (value instanceof Error) return Object.setPrototypeOf(new Error(), prototype);
  if (Array.isArray(value)) return Object.setPrototypeOf([], prototype);
  if (inChain || prototype === Object.prototype || prototype === null) return Object.create(prototype);
  return undefined;
}

/** A recovered failure never reaches the call's outer model-error tagging. Tag it before recording it. */
export function noteRequestRetry(error: unknown, { provider, model }: RequestIdentity, secrets: string[] = []): void {
  const clean = redactedCause(error, secrets);
  const diagnostic = chained(withoutSecrets(errorText(clean), secrets), clean);
  const tagged = Object.assign(diagnostic, {
    ...(provider !== undefined ? { provider: withoutSecrets(provider, secrets) } : {}),
    ...(model !== undefined ? { model: withoutSecrets(model, secrets) } : {}),
  });
  noted(tagged, 'retrying a model request');
}
