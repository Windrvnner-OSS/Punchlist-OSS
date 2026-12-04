import fs from 'node:fs';
import path from 'node:path';
import { checkBeforeFolder } from './operationControlWindow.mjs';

// The first start offers the OneDrive folder and constructs the Store after the choice is saved.
export async function checkFirstFolder({ app, page, home, shared, shots, shown, say }) {
  await page.waitForSelector('#connect #cf-use');
  await shown(app);
  const offered = await page.textContent('#cf-path');
  for (const [w, h] of [[1280, 736], [1024, 640]]) for (const theme of ['dark', 'light']) {
    await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), [w, h]);
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(shots, `desktop-connect-${theme}-${w}x${h}.png`) });
  }
  say('first-start-asks-for-folder', offered === shared && !fs.existsSync(shared), String(offered));
  await checkBeforeFolder(page, say);
  await app.context().addInitScript(() => {
    let store;
    window.storeAssignments = 0;
    Object.defineProperty(window, 'store', {
      configurable: true,
      get: () => store,
      set: (value) => {
        window.storeAssignments++;
        store = value;
      },
    });
  });
  await page.click('#cf-use');
  await page.waitForFunction(() => window.store?.get().boot.stage === 'ready', null, { timeout: 20000 });
  say('ready-creates-one-store', await page.evaluate(() => window.storeAssignments === 1));
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'local', 'settings.json'), 'utf8')).sharedFolder;
  say('folder-connected', saved === shared && fs.existsSync(shared), saved);
  await app.close();
}

// A failed capability read still mounts the existing session failure and offers its own Retry.
export async function checkDescribeFailure({ app, page }, say) {
  await app.evaluate(({ ipcMain }) => {
    const describe = 'punchlist:describe';
    const call = 'punchlist:call';
    const original = ipcMain._invokeHandlers.get(call);
    ipcMain.removeHandler(describe);
    ipcMain.handle(describe, () => { throw new Error('Capability read refused'); });
    ipcMain.removeHandler(call);
    globalThis.sessionLoads = 0;
    ipcMain.handle(call, (event, service, method, args, token) => {
      if (service !== 'session' || method !== 'load') return original(event, service, method, args, token);
      globalThis.sessionLoads++;
      return { ok: false, error: { kind: 'failed', message: 'Session read refused' } };
    });
  });
  await page.reload();
  await page.waitForSelector('#boot-retry');
  await page.evaluate(() => { window.firstStore = window.store; });
  await page.click('#boot-retry');
  await page.waitForFunction(() => document.querySelector('#boot-retry')?.disabled === false);
  const mounted = await page.evaluate(() => window.store === window.firstStore
    && !window.store.get().can.signin && !window.store.get().can.place
    && !document.querySelector('#signin, #connect'));
  const loads = await app.evaluate(() => globalThis.sessionLoads);
  say('failed-describe-mounts-one-store-and-retries-session-without-setup', mounted && loads === 2, String(loads));
  await app.close();
}
