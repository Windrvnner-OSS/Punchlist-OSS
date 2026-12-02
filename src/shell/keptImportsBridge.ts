import type { Result } from '../domain/result';
import type { KeptImports, KeptImportRead } from '../ports';
import type { BridgeApi } from './bridge';

/** The read's late-open callback belongs to the browser adapter, so it stays on the client. */
export function bridgedKeptImports(api: BridgeApi): KeptImports {
  return {
    async read() {
      try {
        const result = await api.call('keptImports', 'read', []) as Result<KeptImportRead>;
        return result.ok ? result.value : 'unavailable';
      } catch { return 'unavailable'; }
    },
    write(changes, replace) {
      try {
        const result = api.persist('keptImports', 'write', [changes, replace]) as Result<boolean>;
        return result.ok && result.value;
      } catch { return false; }
    },
  };
}
