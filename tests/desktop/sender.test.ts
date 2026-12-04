// @vitest-environment node
// The sender check on the main process's IPC handlers (src/desktop/sender.ts):
// only the app window's own top frame is answered.
import { describe, it, expect } from 'vitest';
import { APP_ORIGIN, fromAppWindow, guarded, guardedListener } from '../../src/desktop/sender';

const frame = (url: string) => ({ url });
function appWindow(url = `${APP_ORIGIN}desktop.html`, destroyed = false) {
  const mainFrame = frame(url);
  return { mainFrame, window: { isDestroyed: () => destroyed, webContents: { mainFrame } } };
}

describe('fromAppWindow', () => {
  it('accepts the app window’s own top frame', () => {
    const { mainFrame, window } = appWindow();
    expect(fromAppWindow({ senderFrame: mainFrame }, window)).toBe(true);
  });
  it('refuses a subframe of the app window', () => {
    const { window } = appWindow();
    expect(fromAppWindow({ senderFrame: frame(`${APP_ORIGIN}desktop.html`) }, window)).toBe(false);
  });
  it('refuses a frame of another window', () => {
    const { window } = appWindow();
    const other = appWindow();
    expect(fromAppWindow({ senderFrame: other.mainFrame }, window)).toBe(false);
  });
  it('refuses a frame that is gone (no senderFrame)', () => {
    expect(fromAppWindow({ senderFrame: null }, appWindow().window)).toBe(false);
  });
  it('refuses when there is no window, or it is destroyed', () => {
    const { mainFrame, window } = appWindow(undefined, true);
    expect(fromAppWindow({ senderFrame: mainFrame }, null)).toBe(false);
    expect(fromAppWindow({ senderFrame: mainFrame }, window)).toBe(false);
  });
  it.each(['app://punchlist.evil/desktop.html', 'app://punchlistx/', 'about:blank', '', 'https://example.com/'])(
    'refuses the top frame at %j', (url) => {
      const { mainFrame, window } = appWindow(url);
      expect(fromAppWindow({ senderFrame: mainFrame }, window)).toBe(false);
    });
  it('admits the current frame and drops a retired frame after a reload', () => {
    const { mainFrame, window } = appWindow();
    const seen: string[] = [];
    const listen = guardedListener(() => window, (_event, proof: string) => seen.push(proof));
    const next = frame(`${APP_ORIGIN}desktop.html`);
    window.webContents.mainFrame = next;
    listen({ senderFrame: mainFrame }, 'retired selection');
    listen({ senderFrame: next }, 'current selection');
    expect(seen).toEqual(['current selection']);
  });
});

describe('guarded and guardedListener', () => {
  it('guarded passes the event and arguments to the handler and returns its result', () => {
    const { mainFrame, window } = appWindow();
    const call = guarded(() => window, (e: { senderFrame: typeof mainFrame }, a: number, b: number) => a + b);
    expect(call({ senderFrame: mainFrame }, 2, 3)).toBe(5);
  });
  it('guarded throws without calling the handler for a refused sender', () => {
    let called = 0;
    const call = guarded(() => appWindow().window, () => {
      called++;
      return 1;
    });
    expect(() => call({ senderFrame: frame('app://punchlist/') })).toThrow('Refused');
    expect(called).toBe(0);
  });
  it('guardedListener runs the handler for the app window and ignores any other sender', () => {
    const { mainFrame, window } = appWindow();
    const seen: unknown[] = [];
    const listen = guardedListener(() => window, (e: { senderFrame: typeof mainFrame }) => {
      seen.push(e);
    });
    listen({ senderFrame: frame('app://punchlist/') });
    listen({ senderFrame: mainFrame });
    expect(seen).toHaveLength(1);
  });
  // #1739: A synchronous message that is refused must still be answered, or the sending window blocks for good.
  it('guardedListener answers a refused sender with a null return value and leaves an admitted one alone', () => {
    const { mainFrame, window } = appWindow();
    const listen = guardedListener(() => window, (event: { senderFrame: typeof mainFrame; returnValue?: unknown }) => {
      event.returnValue = 'answered';
    });
    const refused: { senderFrame: typeof mainFrame; returnValue?: unknown } = { senderFrame: frame('app://other/') };
    const admitted: { senderFrame: typeof mainFrame; returnValue?: unknown } = { senderFrame: mainFrame };
    listen(refused);
    listen(admitted);
    expect(refused.returnValue).toBeNull();
    expect(admitted.returnValue).toBe('answered');
  });
});
