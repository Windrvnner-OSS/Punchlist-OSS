/**
 * The desktop app's window: the Store on the real backend, reached across the bridge (bridge.ts) that the preload puts
 * on `window.punchlist`. The window starts from a snapshot of the install’s saved data.
 */
import type { Result } from '../domain/result';
import { Store } from '../app/store';
import type { StartupConnection } from '../app/connection';
import { startInstall } from '../app/installCatalog';
import { resultValue } from '../domain/result';
import { systemClock, ulidIds } from '../adapters/mocks';
import { bridgedKeptImports } from './keptImportsBridge';
import { connectWindowLocal } from './windowLocal';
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
async function startApp() {
  const local = await connectWindowLocal(api);
  const windowLocal = local.ok ? local.value : { read: () => null, write: () => local };
  const store = new Store({
    ...services, sheets: services.sheets ?? csvCodec, local: windowLocal, clock: systemClock, ids: ulidIds,
  }, COMMANDS, { schedule: frameSchedule });
  (window as unknown as { store: Store }).store = store;
  const warn = (message: string) => store.toast(message, 'warn', undefined, 'stays');
  const imports = bridgedKeptImports(api, warn);
  const parts = await imports.read(() => {});
  const reload = { label: 'Reload', run: () => location.reload() };
  if (!local.ok) store.toast(local.error.message, 'warn', reload, 'stays');
  if (typeof parts === 'string') store.toast('The kept imports could not be read', 'warn', reload, 'stays');
  const warnings = await api.call('local', 'warnings', []).catch(() => undefined) as Result<string[]> | undefined;
  if (warnings?.ok) for (const warning of warnings.value) warn(warning);
  await run(store, { ...imports, read: async () => parts }, () => api.active?.() === true);
}

function showStartup(startup: StartupConnection) {
  if (startup.stage === 'signin') page(<SignInPage form={startup.form} />);
  else if (startup.stage === 'connect') page(<ConnectPage form={startup.form} />);
  else void startApp();
}

showStartup(resultValue(await startInstall(services, !!available.repo, showStartup)));
