import fs from 'node:fs';
import path from 'node:path';
import { useFolder } from './operationControlWindow.mjs';

export async function checkFirstFolder({ app, page, home, shared, say }) {
  await page.waitForSelector('#boot-error');
  const before = await page.evaluate(async () => ({
    folder: await window.punchlist.call('place', 'get', []),
    repo: Boolean((await window.punchlist.describe()).repo),
  }));
  say('first-start-has-no-folder', before.folder.value?.suggested === shared && !before.repo && !fs.existsSync(shared));
  const chosen = await useFolder(page, shared);
  const settings = JSON.parse(fs.readFileSync(path.join(home, 'local', 'settings.json'), 'utf8'));
  say('folder-connected', chosen.ok && settings.sharedFolder === shared && fs.existsSync(shared));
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
  const mounted = await page.evaluate(() => window.store === window.firstStore);
  const loads = await app.evaluate(() => globalThis.sessionLoads);
  say('failed-describe-mounts-one-store-and-retries-session', mounted && loads === 2, String(loads));
  await app.close();
}
