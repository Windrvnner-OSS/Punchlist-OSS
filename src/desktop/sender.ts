/**
 * The sender check on the main process's IPC handlers: a message is answered only when it comes from the top frame of
 * the app window, showing the app's own page. Every handler in main.ts is registered through guarded or
 * guardedListener.
 */

/** where the window's own files are served from (see the `app` protocol in main.ts) */
export const APP_ORIGIN = 'app://punchlist/';

interface Frame { url: string }
interface AppWindow { isDestroyed(): boolean; webContents: { mainFrame: Frame } }
/** the part of Electron's IPC event the check reads; `senderFrame` is null once the frame is gone */
interface FromFrame { senderFrame: Frame | null }

/** The window's top frame is read on each message, never kept: a reload replaces it. */
export function fromAppWindow(event: FromFrame, window: AppWindow | null): boolean {
  if (!window || window.isDestroyed() || !event.senderFrame) return false;
  return event.senderFrame === window.webContents.mainFrame && event.senderFrame.url.startsWith(APP_ORIGIN);
}

/** An `ipcMain.handle` handler that refuses (the call rejects) any sender but the app window. */
export function guarded<E extends FromFrame, A extends unknown[], R>(
  window: () => AppWindow | null,
  handler: (e: E, ...a: A) => R,
) {
  return (event: E, ...args: A): R => {
    if (!fromAppWindow(event, window())) throw new Error('Refused: the message is not from the app window.');
    return handler(event, ...args);
  };
}

/**
 * An `ipcMain.on` listener that ignores any sender but the app window. A refused synchronous message is answered with
 * null (#1739): left unanswered, the sending renderer would block for good.
 */
export function guardedListener<E extends FromFrame & { returnValue?: unknown }, A extends unknown[]>(
  window: () => AppWindow | null,
  handler: (e: E, ...a: A) => void,
) {
  return (event: E, ...args: A): void => {
    if (fromAppWindow(event, window())) handler(event, ...args);
    else event.returnValue = null;
  };
}
