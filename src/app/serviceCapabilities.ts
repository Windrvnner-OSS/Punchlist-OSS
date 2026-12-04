import type { Services } from '../ports';
import { capabilities, type Capabilities } from './capabilities';

/** Keep the same snapshot until a port or method becomes available or unavailable. */
export function projectCapabilities(services: Services, previous: Capabilities): Capabilities {
  const next = capabilities(services);
  const flags = Object.keys(next) as (keyof Capabilities)[];
  return flags.some((flag) => next[flag] !== previous[flag]) ? next : previous;
}

/** Demo and test services can be installed or removed by direct assignment (#1739). */
export function observeServices<T extends object>(target: T, changed: () => void): T {
  return new Proxy(target, {
    set(target, key, value, receiver) {
      const written = Reflect.set(target, key, value, receiver);
      if (written) changed();
      return written;
    },
    deleteProperty(target, key) {
      const removed = Reflect.deleteProperty(target, key);
      if (removed) changed();
      return removed;
    },
  });
}
