import type { Failure } from '../domain/result';
import type { AiService } from '../ports';
import { noted } from '../ports/errorNotes';

/** the AI service's calls that go to the model service (the others only read what is recorded) */
const MODEL_CALLS = new Set<PropertyKey>([
  'answer', 'draft', 'reassess', 'dealBrief', 'gaps', 'addresses', 'suggestQuestion', 'layout', 'reword',
  'matchWorkstreams', 'sameMeaning', 'issuesList',
  'phrase', 'checkAll', 'firstPass', 'responses', 'readList', 'memo', 'askedAlready',
]);

/** Follow the latest model answer and publish changes to model connectivity. */
export function watchModel(ai: AiService, status: (down: boolean) => void): AiService {
  let asked = 0;
  let taken = 0;
  const seen = (call: number) => (result: unknown) => {
    if (call < taken || !result || typeof result !== 'object' || !('ok' in result)) return;
    const { ok } = result;
    if (typeof ok !== 'boolean') return;
    taken = call;
    const error = 'error' in result ? result.error as Failure | undefined : undefined;
    status(!ok && error?.kind === 'unreachable');
  };
  // Keep method identity stable until the service actually replaces the method.
  type Call = (...args: unknown[]) => unknown;
  const wrappers = new Map<PropertyKey, { method: Call; wrapped: Call }>();
  return new Proxy(ai, {
    get(target, key) {
      const method = Reflect.get(target, key);
      if (typeof method !== 'function' || !MODEL_CALLS.has(key)) return method;
      const previous = wrappers.get(key);
      if (previous && previous.method === method) return previous.wrapped;
      const wrapped = (...args: unknown[]) => {
        const result = method.apply(target, args);
        if (result instanceof Promise) {
          void result.then(seen(++asked), (error) => noted(error, 'watching a model call that failed'));
        }
        return result;
      };
      wrappers.set(key, { method, wrapped });
      return wrapped;
    },
  });
}
