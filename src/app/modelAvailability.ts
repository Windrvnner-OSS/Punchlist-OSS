import type { Failure } from '../domain/result';
import type { AiService } from '../ports';
import type { State } from './state';

/** the AI service's calls that go to the model service (the others only read what is recorded) */
const MODEL_CALLS = new Set<PropertyKey>([
  'answer', 'draft', 'reassess', 'dealBrief', 'gaps', 'addresses', 'suggestQuestion', 'merge', 'layout', 'reword',
  'sameMeaning', 'issuesList', 'phrase', 'checkAll', 'responses', 'readList', 'memo', 'covers',
]);

/** Follow the latest model answer and publish changes to deal operation availability. */
export function watchModel(
  ai: AiService, status: (down: boolean) => void,
  availability: (next: State['dealCapabilities']) => void,
): AiService {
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
  return new Proxy(ai, {
    get(target, key) {
      const method = Reflect.get(target, key);
      if (typeof method !== 'function' || !MODEL_CALLS.has(key)) return method;
      return (...args: unknown[]) => {
        const result = method.apply(target, args);
        if (result instanceof Promise) void result.then(seen(++asked), () => undefined);
        return result;
      };
    },
    set(target, key, value) {
      const was = (key === 'checkAll' || key === 'checklist') && !!target[key];
      const applied = Reflect.set(target, key, value);
      if (applied && (key === 'checkAll' || key === 'checklist') && was !== !!target[key]) {
        availability({ checkAll: !!target.checkAll, checklist: !!target.checklist });
      }
      return applied;
    },
  });
}
