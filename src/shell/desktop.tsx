/**
 * The desktop app's window: the Store on the real backend, reached across the bridge (bridge.ts) that the preload puts
 * on `window.punchlist`. The window starts from a snapshot of the install’s saved data.
 */
import { Store } from '../app/store';
import { startupConnection } from '../app/connection';
import { systemClock, ulidIds } from '../adapters/mocks';
import { BrowserLocal } from '../adapters/local';
import { IndexedKeptImports } from '../adapters/keptImports';
import { bridgedKeptImports } from './keptImportsBridge';
import { connectWindowLocal } from './windowLocal';
import { moveWindowStorage } from './windowStorageMigration';
import { BootFailed } from '../ui/bootFailed';
import { csvCodec } from '../adapters/spreadsheet';
import { bridged, type BridgeApi, type Available } from './bridge';
import { render } from 'preact';
import { COMMANDS } from '../app/commands/all';
import { frameSchedule, run } from './common';
import { ConnectPage } from '../ui/connect';
import { SignInPage } from '../ui/signin';

const api = (window as unknown as { punchlist: BridgeApi }).punchlist;
// Which methods the backend has decides which features show. If the main process does not answer, every call says
// "unreachable" and the Store keeps retrying, as it does when the backend cannot be reached.
let available: Available;
try { available = await api.describe(); } catch { available = { repo: [], ai: [], docs: [], session: ['load'] }; }
const services = bridged(api, available);
const page = (el: preact.JSX.Element) => {
  document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  render(<div id="app" class="connect"><section class="stage"><main class="view homeview" id="view" tabIndex={-1}>{el}</main></section></div>, document.getElementById('root')!);
};
function bootError(message: string) {
  page(<BootFailed message={message} retry={() => location.reload()} />);
}

async function startApp() {
  const local = await connectWindowLocal(api);
  if (!local.ok) return bootError(local.error.message);
  const imports = bridgedKeptImports(api);
  const legacy = new IndexedKeptImports();
  const moved = await moveWindowStorage(local.value, imports, () => new BrowserLocal().readAll(), legacy);
  legacy.close();
  if (!moved.ok) return bootError(moved.error.message);
  const parts = await imports.read(() => {});
  if (typeof parts === 'string') return bootError('The kept imports could not be read');

  const store = new Store({
    ...services, sheets: services.sheets ?? csvCodec, local: local.value, clock: systemClock, ids: ulidIds,
  }, COMMANDS, { schedule: frameSchedule });
  (window as unknown as { store: Store }).store = store;
  await run(store, { ...imports, read: async () => parts }, true);
}

const startup = await startupConnection(services, !!available.repo, () => location.reload());
if (startup.stage === 'signin') {
  page(<SignInPage form={startup.form} />);
} else if (startup.stage === 'connect') {
  page(<ConnectPage form={startup.form} />);
} else {
  await startApp();
}
