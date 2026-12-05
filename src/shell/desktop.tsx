/**
 * The desktop app's window: the Store on the real backend, reached across the bridge (bridge.ts) that the preload puts
 * on `window.punchlist`. The window starts from a snapshot of the install’s saved data.
 */
import type { Result } from '../domain/result';
import { Store } from '../app/store';
import { systemClock, ulidIds } from '../adapters/mocks';
import { bridgedKeptImports } from './keptImportsBridge';
import { connectWindowLocal } from './windowLocal';
import { csvCodec } from '../adapters/spreadsheet';
import { bridged, type BridgeApi, type Available } from './bridge';
import { COMMANDS } from '../app/commands/all';
import { frameSchedule, run } from './common';

const api = (window as unknown as { punchlist: BridgeApi }).punchlist;
// Which methods the backend has decides which features show. If the main process does not answer, every call says
// "unreachable" and the Store keeps retrying, as it does when the backend cannot be reached.
let available: Available;
try { available = await api.describe(); } catch { available = { repo: [], ai: [], docs: [], session: ['load'] }; }
const services = bridged(api, available);
async function startApp() {
  const local = await connectWindowLocal(api);
  const windowLocal = local.ok ? local.value : { read: () => null, write: () => local };
  const store = new Store({
    ...services, sheets: services.sheets ?? csvCodec, local: windowLocal, clock: systemClock, ids: ulidIds,
  }, COMMANDS, { schedule: frameSchedule });
  (window as unknown as { store: Store }).store = store;
  const warn = (message: string) => store.toast(message, 'warn', undefined, 'stays');
  const imports = bridgedKeptImports(api, warn);
  await run(store, imports, () => api.active?.() === true, {
    localError: local.ok ? undefined : local.error.message,
    async warnings() {
      const result = await api.call('local', 'warnings', []).catch(() => undefined) as Result<string[]> | undefined;
      return result?.ok ? result.value : [];
    },
  });
}

await startApp();
