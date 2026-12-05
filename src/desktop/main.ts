/**
 * The desktop app's main process: one window on the built front end (dist/), with the real backend (composeBackend)
 * behind the bridge in src/shell/bridge.ts. The window side is src/shell/desktop.tsx.
 *
 * What the shell does for the backend, as docs/architecture.md lists it:
 * - serves `punchlist-doc://<token>` for PDF pages, asking the backend which file a token stands for (the window is
 *   given tokens, never paths);
 * - passes LibreOffice (shipped in the app, or an installed copy) as the converter, with its own settings folder;
 * - supplies the machine identity (copied-install check) and whether OneDrive is in touch;
 * - trims the model service's file store on a timer;
 * - keeps to one copy of the app per Windows user, so two copies never append to the same files;
 * - checks the control file (src/control.ts) before anything starts;
 * - signs in to Intelligence (./signin.ts): single sign-on at launch and when the token runs out, or an API key.
 * The window itself calls pickUpIndexing before store.boot(), as the browser demo does.
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, shell } from 'electron';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { composeBackend, type Backend } from '../backend/compose';
import { libreOfficeConverter } from '../backend/convert';
import { nodeFolder } from '../backend/nodeFolder';
import { windowStorage } from '../backend/windowStorage';
import { ok, fail } from '../domain/result';
import { resolveInstall } from '../host/install';
import {
  serve, folderKeeper,
  teamFolders, syncedFolders, startTrim, windowServices, type Places,
} from './host';
import { envKey, modelService } from './model';
import { desktopMeaningFolders } from './meaningWorkerClient';
import { pcBackendOptions } from './pcBackendOptions';
import { aiSignIn, chatgptSession } from './signin';
import { providerSignIn } from './providerSignIn';
import { pickedImports } from './importSelection';
import { APP_ORIGIN, guarded, guardedListener } from './sender';
import { signInBinding, assertControl, control } from '../control';
import { KEPT_TEXT_KEY, type SharedPlace } from '../ports';
import type { Watched } from '../shell/bridge';

// The window's own files are served as app://punchlist/…, a secure origin of its own, rather than file://.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  { scheme: 'punchlist-doc', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

const install = resolveInstall({
  appData: app.getPath('appData'),
  resources: app.isPackaged ? process.resourcesPath : undefined,
});
app.setPath('userData', install.windowPath);

let win: BrowserWindow | null = null;
let backend: Backend | null = null;
let generation = 0;
let documentId = '';
let documentGeneration = 0;
let documentHasBackend = false;

const ownsDocument = (id: string) => !!id && id === documentId;
const ownsFolder = (id: string) => ownsDocument(id) && documentGeneration === generation;
// Intelligence sign-in, made once at start; the backend, started again on a new folder, keeps it
let signin: ReturnType<typeof aiSignIn> | null = null;

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(start, (e) => stop(e));
}

/** One call from the window to the bridge; while the folder is being changed, the backend's services are not there. */
function callBridge(service: string, method: string, args: unknown, id: string) {
  const installService = service === 'place' || service === 'local'
    || service === 'keptImports' || service === 'signin';
  if (!ownsFolder(id) || (!installService && keeper.changing())) {
    return fail({ kind: 'unreachable', message: 'The app’s backend could not be reached.' });
  }
  const work = bridge.call(service, method, args);
  return installService ? work : keeper.track(work);
}

function persistWindow(service: string, method: string, args: unknown, id: string) {
  const localKey = service === 'local' && method === 'put' && Array.isArray(args) ? args[0] : undefined;
  const checkpoint = localKey === KEPT_TEXT_KEY || (service === 'keptImports' && method === 'write');
  if (ownsDocument(id) && (ownsFolder(id) || checkpoint || localKey === 'alive')) {
    return bridge.persist(service, method, args);
  }
  return fail({ kind: 'failed', message: 'The window data write was refused' });
}

function stop(e: unknown) {
  dialog.showErrorBox('Punchlist could not start', e instanceof Error ? e.message : String(e));
  app.exit(1);
}

// Install services are always available. Deal services are available once a folder is connected.
let bridge = serve({});
let storage: ReturnType<typeof windowStorage>;
const selectedImports = pickedImports();
let stopTrim: (() => void) | undefined;

function installBridgeHandlers() {
  const ownWindow = () => win;
  ipcMain.on('punchlist:document', guardedListener(ownWindow, (event) => { event.returnValue = documentId; }));
  ipcMain.on('punchlist:active', guardedListener(ownWindow, (event, id: string) => {
    event.returnValue = ownsFolder(id);
  }));
  ipcMain.on('punchlist:import-selection', guardedListener(ownWindow, (_event, file: string, id: string) => {
    if (ownsFolder(id)) selectedImports.add(file);
  }));
  ipcMain.handle('punchlist:describe', guarded(ownWindow, (_event, id: string) => {
    if (!ownsFolder(id)) throw new Error('The window no longer owns the Punchlist folder.');
    const available = bridge.describe();
    if (available.signin) {
      available.signin = available.signin.filter((method) =>
        (method !== 'signIn' || signin?.sso) && (method !== 'paste' || control.signIn.apiKey));
    }
    return available;
  }));
  ipcMain.handle('punchlist:call', guarded(ownWindow,
    (_event, service: string, method: string, args: unknown, id: string) => callBridge(service, method, args, id)));
  const persist = guarded(ownWindow, (_event, service: string, method: string, args: unknown, id: string) =>
    persistWindow(service, method, args, id));
  ipcMain.on('punchlist:persist', (event, service: string, method: string, args: unknown, id: string) => {
    try { event.returnValue = persist(event, service, method, args, id); }
    catch { event.returnValue = fail({ kind: 'failed', message: 'The window data write was refused' }); }
  });
}

function sendChange(service: Watched, change?: unknown) {
  if (win && !win.isDestroyed() && (service === 'local' || ownsFolder(documentId))) {
    win.webContents.send('punchlist:watch', service, change ?? null);
  }
}

async function start() {
  try {
    assertControl();
    storage = windowStorage(nodeFolder(install.places().localPath));
  } catch (error) {
    stop(error);
    return;
  }
  storage.local.watchChanges((change) => sendChange('local', change));
  installBridgeHandlers();
  const dist = path.join(app.getAppPath(), 'dist');
  protocol.handle('app', (req) => {
    const rel = decodeURIComponent(new URL(req.url).pathname);
    const file = path.normalize(path.join(dist, rel));
    if (!file.startsWith(dist + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).href);
  });
  protocol.handle('punchlist-doc', async (req) => {
    const file = backend?.fileFor(new URL(req.url).hostname);
    if (!file) return new Response('Not found', { status: 404 });
    const r = await net.fetch(pathToFileURL(file).href);
    return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/pdf', 'access-control-allow-origin': 'app://punchlist' } });
  });
  // quitting waits for a change of folder under way and then for the backend's writes in flight (each at most CLOSE_WAIT_MS),
  // then exits (quit is not asked again: it would wait on this once more)
  let quitting = false;
  app.on('will-quit', (e) => { signin?.close(); if (quitting) return; quitting = true; if (!backend && !keeper.changing()) return; e.preventDefault(); void keeper.close().finally(() => app.exit(0)); });
  signin = aiSignIn({
    provider: control.models.service,
    address: control.models.address,
    ssoSite: control.north.ssoSite,
    sso: control.signIn.sso,
    apiKey: control.signIn.apiKey,
    browserSignIn: providerSignIn(control, { store: chatgptSession(install.places().localPath) }),
    binding: signInBinding(control),
    dir: install.places().localPath,
    fallback: control.models.service === 'claude' ? envKey() : undefined,
    parent: () => win,
    probe: (token) => modelService({ token }).service,
  });
  app.on('window-all-closed', () => app.quit());
  if (!keeper.reopen()) serveOn(null);
  Menu.setApplicationMenu(null);
  open();
  signin?.start();
  // Keep looking for the saved folder even when there is no renderer setup form.
  const reopen = setInterval(() => {
    if (!backend) keeper.reopen();
  }, 5000);
  app.once('will-quit', () => clearInterval(reopen));
}

/**
 * This PC's Punchlist folder and the backend on it (folderKeeper in ./host.ts): started on the connected folder at launch
 * if it can be, and again when a person connects or changes one. A folder that cannot be used leaves the app as it was.
 */
const keeper = folderKeeper<Backend>({
  localPath: install.places().localPath,
  start: (folder, from) => carryOver(compose(folder, install.places(), from?.person()), from, folder),
  committed: () => { generation++; },
  changed: serveOn,
});

/**
 * A backend started in place of another goes on serving the pages the window was given links to: the window is not started
 * again when a change goes back to the folder it had, and keeps the pages it has shown. (After a change that succeeds, the
 * window starts again and asks for its pages afresh.)
 */
function carryOver(b: Backend, from: Backend | null, folder: string): Backend {
  // only on the folder the window is on: after a change to another folder it starts again, and the last backend is let go
  if (!from || folder !== keeper.state().path) return b;
  const own = b.fileFor; const theirs = from.fileFor;
  return { ...b, fileFor: (token) => own(token) ?? theirs(token) };
}

async function loadWithoutFolder() {
  const { missing } = keeper.state();
  return fail({ kind: 'failed', message: missing ?? 'No Punchlist folder is connected.' });
}

/**
 * The window can read setup status even when there is no folder backend.
 */
function serveOn(b: Backend | null) {
  stopTrim?.();
  stopTrim = undefined;
  backend = b;
  const local = { ...windowServices(storage), place, ...(signin ? { signin: signin.service } : {}) };
  if (!b) {
    bridge = serve({ ...local, session: { load: loadWithoutFolder } });
    return;
  }
  bridge = serve({
    ...local, repo: b.repo, ai: b.ai, docs: b.docs, sheets: b.sheets, qaLogs: b.qaLogs,
    session: b.session, conversations: b.conversations, fs: files(),
  });
  const send = (service: Watched) => (change?: unknown) => {
    if (backend === b) sendChange(service, change);
  };
  b.repo.watch(send('repo'));
  b.conversations.watch?.(send('conversations'));
  stopTrim = startTrim(b);
  if (documentId && !documentHasBackend && documentGeneration === generation) {
    // A window without a backend reloads when the saved folder becomes available.
    generation++;
    restart();
  }
}

/** Reload the window after the folder request has reached it. */
const restart = () => { setTimeout(() => win?.webContents.reload(), 0); };

/** Shared-folder status and changes for the catalog. */
const place: SharedPlace = {
  async get() {
    const now = keeper.state();
    return ok({
      path: now.path,
      found: now.path ? [] : await teamFolders(await syncedFolders()),
      suggested: install.places().suggested,
      ...(now.missing ? { missing: now.missing } : {}),
    });
  },
  async use(folder: string) {
    const before = generation;
    const result = await keeper.use(folder);
    if (!result.ok) return result;
    const status = await place.get();
    if (generation !== before) restart();
    return status;
  },
};

/** What the backend is told about the sign-in: whether a call waits on a window, on a key, who is in, and SSO again. */
function signInOptions(si: NonNullable<typeof signin>) {
  return {
    signingIn: () => si.holder.waiting() && si.prompting(),
    signedOut: () => si.holder.waiting() && !si.prompting(),
    signedInNow: () => si.holder.signedIn(),
    ...(si.sso ? { signInAgain: () => void si.service.signIn() } : {}),
  };
}

/** The backend on this PC's folders and the chosen model service; `person` is who was signed in on the backend it replaces. */
function compose(sharedPath: string, places: Places, person?: string | null): Backend {
  for (const dir of [places.localPath, places.workPath]) fs.mkdirSync(dir, { recursive: true });
  const soffice = install.soffice();
  const convert = soffice ? libreOfficeConverter({ soffice, profile: places.libreOfficeProfile }) : undefined;
  const { service } = modelService({ convert, ...(signin ? { token: signin.holder } : {}) });
  const resources = app.isPackaged ? process.resourcesPath : undefined;
  return composeBackend({
    ...pcBackendOptions(sharedPath, places, { meaning: desktopMeaningFolders(app.getAppPath(), resources) }),
    sharedPath, localPath: places.localPath, workPath: places.workPath, person,
    service, convert, ...(signin ? signInOptions(signin) : {}),
  });
}

/** The host file operations and folder picker. */
function files() {
  return {
    readPath: selectedImports.read,
    async pickFolders() {
      if (!win) return fail({ kind: 'failed', message: 'No window to show the folder picker in.' });
      const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'multiSelections'] });
      return ok(r.canceled ? [] : r.filePaths);
    },
  };
}

function open() {
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 1024, minHeight: 640, show: false, title: 'Punchlist',
    webPreferences: { preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: true },
  });
  win.once('ready-to-show', () => win?.show());
  // The window shows the app and nothing else: a link to the web opens in the browser, and nothing navigates away.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) void shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(APP_ORIGIN)) e.preventDefault(); });
  if (!app.isPackaged) win.webContents.on('before-input-event', (_e, input) => { if (input.key === 'F12' && input.type === 'keyDown') win?.webContents.toggleDevTools(); });
  win.webContents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) selectedImports.clear();
  });
  // #1739: A reload can start while the old document still owns its catalog controls.
  win.webContents.on('did-navigate', () => {
    documentId = randomUUID();
    documentGeneration = generation;
    documentHasBackend = !!backend;
  });
  win.on('closed', () => {
    selectedImports.clear();
    win = null;
  });
  void win.loadURL(`${APP_ORIGIN}desktop.html`);
}
