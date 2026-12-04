/**
 * The preload: runs in the window, sandboxed, before the app. It puts the bridge (src/shell/bridge.ts `BridgeApi`) on
 * `window.punchlist` and nothing else. Only `electron` may be imported here, because a sandboxed preload cannot load
 * other modules; the channel names are written out for that reason.
 */
import { contextBridge, ipcRenderer, webUtils } from 'electron';

const listeners = {
  repo: new Set<(change: unknown) => void>(),
  conversations: new Set<(change: unknown) => void>(),
  local: new Set<(change: unknown) => void>(),
};
ipcRenderer.on('punchlist:watch', (_e, service: keyof typeof listeners, change: unknown) => { for (const l of listeners[service] ?? []) l(change); });

// The token stays in the isolated preload and is bound once for this top-level document.
let documentId: string | undefined;
const documentToken = () => documentId ??= ipcRenderer.sendSync('punchlist:document') as string;

contextBridge.exposeInMainWorld('punchlist', {
  describe: () => ipcRenderer.invoke('punchlist:describe', documentToken()),
  active: () => ipcRenderer.sendSync('punchlist:active', documentToken()) === true,
  call: (service: string, method: string, args: unknown[]) =>
    ipcRenderer.invoke('punchlist:call', service, method, args, documentToken()),
  on(service: keyof typeof listeners, listener: (c: unknown) => void) {
    const set = listeners[service]; if (!set) return () => {};
    set.add(listener); return () => { set.delete(listener); };
  },
  pathFor(file: File) {
    const path = webUtils.getPathForFile(file);
    if (path) ipcRenderer.send('punchlist:import-selection', path, documentToken());
    return path;
  },
  persist: (service: string, method: string, args: unknown[]) =>
    ipcRenderer.sendSync('punchlist:persist', service, method, args, documentToken()),
});
