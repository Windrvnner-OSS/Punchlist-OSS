import fs from 'node:fs';
import path from 'node:path';
import { openQuestionResponse, responseBox, typeBeforeClose } from './closeWindow.mjs';
import { interruptedStatus } from './operationControlWindow.mjs';

export async function pickReplacement(app, page, folder) {
  await app.evaluate(({ dialog }, target) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original;
      return { canceled: false, filePaths: [target] };
    };
  }, folder);
  await page.evaluate(() => store.ui({ settings: true }));
  await page.click('#s-shared-change');
  await page.waitForSelector('#s-shared-use');
}

export async function controlCheckpoints(app, holdReload = true) {
  await app.evaluate(({ BrowserWindow, ipcMain }, holdReload) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const reload = contents.reload;
    if (holdReload) contents.reload = () => { globalThis.checkpointReloaded = true; };
    const channel = 'punchlist:persist';
    const handler = ipcMain.listeners(channel)[0];
    globalThis.checkpointRefusals = [];
    globalThis.checkpointAttempts = [];
    globalThis.checkpointReloaded = false;
    globalThis.restoreCheckpointTest = () => {
      ipcMain.removeAllListeners(channel);
      ipcMain.on(channel, handler);
      contents.reload = reload;
    };
    ipcMain.removeAllListeners(channel);
    ipcMain.on(channel, (event, service, method, args, token) => {
      const checkpoint = service === 'local' && args[0] === 'kept-drafts' ? 'field'
        : service === 'keptImports' ? 'import' : null;
      if (checkpoint) globalThis.checkpointAttempts.push(checkpoint);
      if (globalThis.checkpointRefusals.includes(checkpoint)) {
        event.returnValue = { ok: false, error: { kind: 'failed', message: 'Test refusal' } };
      } else {
        handler(event, service, method, args, token);
      }
    });
  }, holdReload);
}

export async function refuseCheckpoints(app, refusals) {
  await app.evaluate((_electron, kinds) => {
    globalThis.checkpointRefusals = kinds;
    globalThis.checkpointAttempts = [];
  }, refusals);
}

async function waitForCheckpointOutcome(app, page) {
  const deadline = Date.now() + 15000;
  for (;;) {
    const [refused, moved] = await Promise.all([
      page.locator('#s-shared [role=alert]').count(),
      app.evaluate(() => globalThis.checkpointReloaded),
    ]);
    if (refused || moved) return;
    if (Date.now() >= deadline) throw new Error('Folder selection did not settle');
    await page.waitForTimeout(50);
  }
}

export async function openImport(page, dealId) {
  await page.evaluate((id) => { location.hash = '#qa-' + id; }, dealId);
  await page.click('#qa-cols');
  await page.click('#qa-import');
  await page.waitForSelector('.imdlg');
}

export async function closeImport(page) {
  await page.keyboard.press('Escape');
  await page.waitForSelector('.imdlg', { state: 'detached' });
}

async function checkReplacementCheckpoint(app, page, fixture, say) {
  const { folder, settingsFile, original, dealId, csv } = fixture;
  await controlCheckpoints(app);
  try {
    await openImport(page, dealId);
    await page.setInputFiles('#im-file', csv);
    await page.waitForSelector('.immap');
    await closeImport(page);

    const cases = [
      { refused: ['field'], choice: '' },
      { refused: ['import'], choice: '2' },
      { refused: ['field', 'import'], choice: '3' },
    ];
    for (const { refused, choice } of cases) {
      await refuseCheckpoints(app, ['field', 'import']);
      await openImport(page, dealId);
      const mapping = page.locator('[data-immap="askedBy"]');
      await mapping.selectOption(choice, { timeout: 15000 });
      await closeImport(page);
      const draft = `  Draft before switching with refused ${refused.join(' and ')}.  `;
      await openQuestionResponse(page, dealId);
      await typeBeforeClose(page.locator(responseBox), draft);
      await pickReplacement(app, page, folder);
      await refuseCheckpoints(app, refused);
      await page.click('#s-shared-use');
      await waitForCheckpointOutcome(app, page);
      const attempts = await app.evaluate(() => globalThis.checkpointAttempts);
      const state = await page.evaluate(async (selector) => ({
        folder: await window.punchlist.call('place', 'get', []),
        deals: await window.punchlist.call('repo', 'list', ['deal']),
        draft: document.querySelector(selector).value,
        editable: !document.body.inert,
      }), responseBox);
      const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).sharedFolder;
      const unchanged = saved === original && state.folder.value?.path === original
        && state.deals.ok && state.deals.value.length > 0 && state.draft === draft && state.editable;
      say(`replacement-refused-before-native-switch-${refused.join('-')}`,
        unchanged && attempts.includes('field') && attempts.includes('import'), JSON.stringify({ saved, attempts }));
      if (!unchanged) return null;
      const resumed = await page.evaluate(async ({ id, text }) => {
        const written = await store.dispatch(store.commandNamed('CreateQuestion'), { dealId: id, text });
        return written.ok && typeof store.services.local.read('alive')?.[store.windowId] === 'string';
      }, { id: dealId, text: `Check after the ${refused.join(' and ')} checkpoint refusal.` });
      say(`replacement-refusal-keeps-admission-and-heartbeat-${refused.join('-')}`, resumed);
      await page.click('#s-close');
    }
    await pickReplacement(app, page, folder);
    return { choice: cases.at(-1).choice };
  } finally {
    await app.evaluate(() => globalThis.restoreCheckpointTest());
  }
}

async function openOldControls(page, dealId) {
  const opId = await interruptedStatus(page, dealId);
  await page.locator(`#interrupted-${opId}`).getByRole('button', { name: 'Discard', includeHidden: true })
    .evaluate((button) => button.click());
  await page.waitForSelector('#ask-go');
  await page.evaluate(() => {
    const intent = store.noticeIntents.create('Apply Choice', async () => {
      window.testOldNoticeRan = true;
      return { ok: true, value: { kind: 'action', data: null } };
    });
    store.toast('Pending folder-local choice', 'warn', intent, 'stays');
  });
  return opId;
}

async function checkHeldControls(page, opId, draft, selection, admitted, say) {
  await page.waitForFunction(() => document.body.inert);
  await page.locator(responseBox).evaluate((field) => field.focus());
  await page.keyboard.insertText('Do not insert during replacement');
  const attempt = () => page.evaluate(async (selector) => ({
    active: window.punchlist.active(),
    frozen: document.body.inert,
    dispatch: await store.dispatch(store.commandNamed('CreateDeal'), { name: 'Refuse during handoff', folders: [] }),
    draft: document.querySelector(selector).value,
  }), responseBox);
  const preparing = await attempt();
  say('replacement-holds-typing-and-fresh-admission-during-preparation',
    preparing.active && preparing.frozen && preparing.dispatch.error?.kind === 'failed' && preparing.draft === draft,
    JSON.stringify(preparing));
  // A bridge round trip lets main receive any premature place.use before the journal reply is released.
  await page.evaluate(() => window.punchlist.call('place', 'get', []));
  say('replacement-drains-pending-journal-before-native-switch', await selection.phase() === null);

  await admitted.release();
  const queued = await page.evaluate(async () => ({
    admitted: await window.admittedEdit, queued: await window.queuedEdit,
  }));
  say('replacement-refuses-queued-continuation-and-keeps-admitted-edit',
    queued.admitted.ok && queued.queued.error?.kind === 'failed', JSON.stringify(queued));
  await selection.wait('preparing');
  await selection.publish();
  await selection.wait('published');
  const published = await attempt();
  say('replacement-retires-old-admission-before-native-reply',
    !published.active && published.frozen && published.dispatch.error?.kind === 'notFound', JSON.stringify(published));
  await page.locator('#ask-go').evaluate((button) => button.click());
  await page.waitForFunction(() => {
    const toast = document.querySelector('#toast')?.textContent;
    return toast?.includes('Couldn’t discard') && toast?.includes('Catalog session is no longer available');
  });
  await page.getByRole('button', { name: 'Apply Choice', includeHidden: true }).evaluate((button) => button.click());
  const stale = await page.evaluate((id) => ({
    noticeRan: !!window.testOldNoticeRan,
    interrupted: store.get().ops[id]?.state === 'interrupted',
  }), opId);
  say('replacement-refuses-issued-confirmation-and-local-notice',
    stale.interrupted && !stale.noticeRan, JSON.stringify(stale));
}

async function holdPendingJournalReply(app, dealId) {
  await app.evaluate(({ ipcMain }, dealId) => {
    const channel = 'punchlist:call';
    const original = ipcMain._invokeHandlers.get(channel);
    const reply = new Promise((resolve) => { globalThis.releaseTestJournal = resolve; });
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, service, method, args, token) => {
      const pending = service === 'repo' && method === 'transaction'
        && args[0].writes?.some(({ kind, data }) =>
          kind === 'op' && data.state === 'pending' && data.dealId === dealId);
      const result = await original(event, service, method, args, token);
      if (pending && result.ok) {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, original);
        globalThis.testJournalDurable = true;
        await reply;
      }
      return result;
    });
  }, dealId);
  return {
    release: () => app.evaluate(() => globalThis.releaseTestJournal()),
    wait: async () => {
      const deadline = Date.now() + 15000;
      while (!await app.evaluate(() => globalThis.testJournalDurable)) {
        if (Date.now() >= deadline) throw new Error('The pending journal reply was never held');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
  };
}

async function queueOriginalEdits(app, page, dealId) {
  const admitted = await holdPendingJournalReply(app, dealId);
  await page.evaluate((id) => {
    const edit = store.commandNamed('EditDeal');
    window.admittedEdit = store.dispatch(edit, { dealId: id, counterparty: 'Admitted before switching' });
    window.queuedEdit = store.dispatch(edit, { dealId: id, counterparty: 'Queued during switching' });
  }, dealId);
  await admitted.wait();
  return admitted;
}

async function checkReplacementRetry(app, page, fixture, say) {
  const { folder, original, dealId, choice } = fixture;
  const draft = '  Draft after refusal.\nSecond line.  ';
  await page.click('#s-close');
  const questionId = await openQuestionResponse(page, dealId);
  await typeBeforeClose(page.locator(responseBox), draft);
  await pickReplacement(app, page, folder);
  const opId = await openOldControls(page, dealId);
  const admitted = await queueOriginalEdits(app, page, dealId);
  const selection = await holdNativeReply(app);
  const moved = page.waitForEvent('load');
  await page.locator('#s-shared-use').evaluate((button) => button.click());
  try {
    await checkHeldControls(page, opId, draft, selection, admitted, say);
  } finally {
    await admitted.release();
    await selection.publish();
    await selection.release();
  }
  await moved;
  await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
  const empty = await page.evaluate(async () => {
    const deals = await store.services.repo.list('deal');
    const operations = await store.services.repo.list('op');
    return deals.ok && !deals.value.length && operations.ok && !operations.value.length;
  });
  say('replacement-folder-keeps-no-original-writes', empty);
  await pickReplacement(app, page, original);
  const returned = page.waitForEvent('load');
  await page.click('#s-shared-use');
  await returned;
  await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
  const durable = await page.evaluate(async ([dealId, opId]) => ({
    deal: await store.services.repo.get('deal', dealId),
    interrupted: await store.services.repo.get('op', opId),
  }), [dealId, opId]);
  say('return-to-original-keeps-admitted-edit-and-interrupted-action',
    durable.deal.value?.envelope.data.counterparty === 'Admitted before switching'
    && durable.interrupted.value?.envelope.data.state === 'interrupted');
  await openQuestionResponse(page, dealId, questionId);
  say('replacement-reload-restores-exact-draft', await page.inputValue(responseBox) === draft);
  await openImport(page, dealId);
  const restored = await page.locator('[data-immap="askedBy"]').inputValue({ timeout: 15000 });
  say('replacement-reload-restores-exact-import-choice', restored === choice, JSON.stringify({ restored, choice }));
  await closeImport(page);

  await pickReplacement(app, page, original);
  await page.click('#s-shared-use');
  await page.waitForSelector('#s-shared-change');
  const same = await page.evaluate(() => !document.body.inert && window.punchlist.active());
  say('same-folder-selection-resumes-original-window', same);
  await page.click('#s-close');
}

async function holdNativeReply(app) {
  await app.evaluate(({ BrowserWindow, ipcMain }, holdReload) => {
    const channel = 'punchlist:call';
    const original = ipcMain._invokeHandlers.get(channel);
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const reload = contents.reload;
    const prepare = new Promise((resolve) => { globalThis.publishTestFolder = resolve; });
    const held = new Promise((resolve) => { globalThis.releaseFolderReply = resolve; });
    globalThis.replacementPhase = null;
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, service, method, args, token) => {
      if (service !== 'place' || method !== 'use') return original(event, service, method, args, token);
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, original);
      contents.reload = () => {};
      globalThis.replacementPhase = 'preparing';
      await prepare;
      const result = await original(event, service, method, args, token);
      globalThis.replacementPhase = result.ok ? 'published' : 'refused';
      await held;
      contents.reload = reload;
      contents.reload();
      return result;
    });
  });
  return {
    async wait(phase) {
      const deadline = Date.now() + 15000;
      while ((await app.evaluate(() => globalThis.replacementPhase)) !== phase) {
        if (Date.now() >= deadline) throw new Error(`Replacement did not reach ${phase}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    phase: () => app.evaluate(() => globalThis.replacementPhase),
    publish: () => app.evaluate(() => globalThis.publishTestFolder()),
    release: () => app.evaluate(() => globalThis.releaseFolderReply()),
  };
}

export async function checkSettingsReplacement(app, page, { root, home, shared, dealId }, say) {
  const folder = path.join(root, 'Refused');
  const csv = path.join(root, 'Folder handoff.csv');
  fs.writeFileSync(csv, 'Number,Question,Submitted by,Other contact\n1,What consents are outstanding?,Counsel,Analyst');
  const settingsFile = path.join(home, 'local', 'settings.json');
  const fixture = { folder, settingsFile, original: shared, dealId, csv };
  const checkpoint = await checkReplacementCheckpoint(app, page, fixture, say);
  if (!checkpoint) return false;
  await checkReplacementRetry(app, page, { ...fixture, ...checkpoint }, say);
  return true;
}
