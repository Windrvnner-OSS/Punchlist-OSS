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
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { composeBackend, type Backend } from '../backend/compose';
import { libreOfficeConverter } from '../backend/convert';
import { nodeFolder } from '../backend/nodeFolder';
import { windowStorage } from '../backend/windowStorage';
import { ok, fail } from '../domain/result';
import { resolveInstall } from '../host/install';
import {
  serve, machineIdentity, inTouchWith, inOneDrive, folderKeeper,
  teamFolders, syncedFolders, startTrim, windowServices, type Places,
} from './host';
import { envKey, modelService } from './model';
import { desktopMeaning } from './meaningWorkerClient';
import { aiSignIn } from './signin';
import { providerSignIn } from './providerSignIn';
import { pickedFile, writePickedFile } from './pickedFile';
import { pickedImports } from './importSelection';
import { APP_ORIGIN, guarded, guardedListener } from './sender';
import { signInBinding, assertControl, control } from '../control';
import { KEPT_TEXT_KEY } from '../ports';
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

// What the window can call right now: the shared-folder and sign-in services always, and the backend's services once a folder is connected (serveOn).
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
    address: control.north.address,
    ssoSite: control.north.ssoSite,
    sso: control.signIn.sso,
    apiKey: control.signIn.apiKey,
    browserSignIn: providerSignIn(),
    binding: signInBinding(control),
    dir: install.places().localPath,
    fallback: control.models.service === 'claude' ? envKey() : undefined,
    parent: () => win,
    probe: (token) => modelService({ token }).service,
  });
  app.on('window-all-closed', () => app.quit());
  if (!keeper.reopen()) serveOn(null);   // never stops the app: with no folder, or one that cannot be used, the window shows the connect page
  Menu.setApplicationMenu(null);
  open();
  signin?.start();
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

/**
 * What the window can call follows the backend: all of its services while one runs, else only the shared-folder service
 * and the sign-in (sign-in comes first, decisions: "Intelligence sign-in"), and the window asks for a folder.
 */
function serveOn(b: Backend | null) {
  stopTrim?.();
  stopTrim = undefined;
  backend = b;
  const local = { ...windowServices(storage), place, ...(signin ? { signin: signin.service } : {}) };
  if (!b) {
    bridge = serve(local);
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
    // A Connect document must start over when its folder becomes available, including delayed rollback.
    generation++;
    restart();
  }
}

/** the window starts again, on the app or on the connect page, after the answer under way has reached it */
const restart = () => { setTimeout(() => win?.webContents.reload(), 0); };

/** The shared-folder service the window's connect screen and Settings use. */
const place = {
  async get() {
    // The connected folder was away at launch, or the backend could not start on it: it is looked at again here, as the
    // connect page asks every few seconds, and the window starts again on the app once the backend runs.
    keeper.reopen();
    const now = keeper.state();
    // the team's folders are looked for on each call: a shortcut a person has just added shows up when the connect page looks again
    return ok({
      path: now.path,
      found: now.path ? [] : await teamFolders(await syncedFolders()),
      suggested: install.places().suggested,
      ...(now.missing ? { missing: now.missing } : {}),
    });
  },
  async pick() {
    if (!win) return fail({ kind: 'failed', message: 'No window to show the folder picker in.' });
    const suggested = install.places().suggested;
    const r = await dialog.showOpenDialog(win, { title: 'Choose the Punchlist folder', properties: ['openDirectory', 'createDirectory'], ...(suggested ? { defaultPath: path.dirname(suggested) } : {}) });
    return ok(r.canceled || !r.filePaths[0] ? null : { path: r.filePaths[0], inOneDrive: inOneDrive(r.filePaths[0]) });
  },
  async use(folder: string) {
    const before = generation;
    const r = await keeper.use(folder);
    if (r.ok && generation !== before) restart();
    return r;
  },
};

/** The backend on this PC's folders and the chosen model service; `person` is who was signed in on the backend it replaces. */
function compose(sharedPath: string, places: Places, person?: string | null): Backend {
  for (const dir of [places.localPath, places.workPath]) fs.mkdirSync(dir, { recursive: true });
  const soffice = install.soffice();
  const convert = soffice ? libreOfficeConverter({ soffice, profile: places.libreOfficeProfile }) : undefined;
  const { service } = modelService({ convert, ...(signin ? { token: signin.holder } : {}) });
  const machine = machineIdentity();
  const resources = app.isPackaged ? process.resourcesPath : undefined;
  const meaning = desktopMeaning(places.localPath, app.getAppPath(), resources);
  return composeBackend({
    meaning,
    sharedPath, localPath: places.localPath, workPath: places.workPath, person,
    label: os.hostname(), user: () => os.userInfo().username, machine: machine ? () => machine : undefined,
    service, convert, inTouch: inTouchWith(sharedPath), ...(signin ? ((si) => ({ signingIn: () => si.holder.waiting() && si.prompting(), signedOut: () => si.holder.waiting() && !si.prompting(), signedInNow: () => si.holder.signedIn(), ...(si.sso ? { signInAgain: () => void si.service.signIn() } : {}) }))(signin) : {}),
  });
}

/** The file dialogs: folders for a deal, and where to save an export. */
const picked = new Map<string, ReturnType<typeof pickedFile>>();   // places picked with pickSave, by id
const written = new Map<string, string>();  // files written there, by the same id, so the notice can open them
function files() {
  return {
    readPath: selectedImports.read,
    async pickFolders() {
      if (!win) return fail({ kind: 'failed', message: 'No window to show the folder picker in.' });
      const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'multiSelections'] });
      return ok(r.canceled ? [] : r.filePaths);
    },
    async save(name: string, bytes: Uint8Array) {
      if (!win) return fail({ kind: 'failed', message: 'Couldn’t save the file' });
      const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('documents'), name) });
      if (r.canceled || !r.filePath) return ok('canceled' as const);
      try {
        fs.writeFileSync(r.filePath, bytes);
        return ok({ path: r.filePath });
      } catch (error) {
        return fail({ kind: 'failed', message: `Couldn’t save the file: ${(error as Error).message}` });
      }
    },
    /** one file in more than one kind (the deal memo: Word or PDF), picked before it is made: the kind is the one the chosen name ends in, else the first, whose extension is then added */
    async pickSave(name: string, kinds: { label: string; ext: string }[]) {
      if (!win || !kinds.length) return fail({ kind: 'failed', message: 'Couldn’t save the file' });
      const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('documents'), `${name}.${kinds[0].ext}`), filters: kinds.map((k) => ({ name: k.label, extensions: [k.ext] })) });
      if (r.canceled || !r.filePath) return ok(null);
      const ext = path.extname(r.filePath).slice(1).toLowerCase(); const k = kinds.find((x) => x.ext === ext);
      const id = randomUUID();
      picked.set(id, pickedFile(k ? r.filePath : `${r.filePath}.${kinds[0].ext}`));
      return ok({ id, ext: (k ?? kinds[0]).ext });
    },
    /** writes successfully only once to a place the person picked: the window can't name a path of its own */
    async writePicked(id: string, bytes: Uint8Array) {
      return writePickedFile(picked, written, id, bytes);
    },
    /** opens a file written with writePicked, in the PC's own app for its kind (Word, a PDF reader) */
    async openPicked(id: string) {
      const file = written.get(id); if (!file) return fail({ kind: 'failed', message: 'Couldn’t open the file' });
      const err = await shell.openPath(file); return err ? fail({ kind: 'failed', message: `Couldn’t open the file: ${err}` }) : ok('opened' as const);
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
