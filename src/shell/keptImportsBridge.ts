import type { Result } from '../domain/result';
import type { KeptImports, KeptImportRead } from '../ports';
import type { BridgeApi } from './bridge';

/** The read's late-open callback belongs to the browser adapter, so it stays on the client. */
export function bridgedKeptImports(api: BridgeApi, warn?: (message: string) => void): KeptImports {
  return {
    async read() {
      try {
        const result = await api.call('keptImports', 'read', []) as Result<KeptImportRead>;
        return result.ok ? result.value : 'unavailable';
      } catch { return 'unavailable'; }
    },
    write(changes, replace) {
      try {
        const receipt = api.persist('keptImports', 'write', [changes, replace]);
        const result = receipt as Result<{ saved: boolean; warnings: string[] }>;
        if (!result.ok) return false;
        for (const message of result.value.warnings) {
          try {
            warn?.(message);
          } catch {
            // A failed observer cannot undo the saved write.
          }
        }
        return result.value.saved;
      } catch {
        return false;
      }
    },
  };
}
