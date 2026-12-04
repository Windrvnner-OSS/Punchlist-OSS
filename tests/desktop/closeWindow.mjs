import { controlCheckpoints, refuseCheckpoints, openImport, closeImport } from './folderReplacement.mjs';

async function requestClose(app) {
  return app.evaluate(({ BrowserWindow }) => new Promise((resolve) => {
    const window = BrowserWindow.getAllWindows()[0];
    const contents = window.webContents;
    const finish = (closed) => {
      contents.removeListener('will-prevent-unload', refused);
      window.removeListener('closed', succeeded);
      resolve(closed);
    };
    const refused = () => finish(false);
    const succeeded = () => finish(true);
    contents.once('will-prevent-unload', refused);
    window.once('closed', succeeded);
    window.close();
  }));
}

async function editChoice(page, dealId, choice) {
  await openImport(page, dealId);
  await page.locator('[data-immap="askedBy"]').selectOption(choice);
  await closeImport(page);
  await page.evaluate(() => { location.hash = ''; });
}

async function holdQuestionWrite(page, dealId) {
  return page.evaluate(async (id) => {
    const { repo, local } = store.services;
    const transaction = repo.transaction.bind(repo);
    let entered, release;
    const ready = new Promise((resolve) => { entered = resolve; });
    const reply = new Promise((resolve) => { release = resolve; });
    repo.transaction = async (tx) => {
      const result = await transaction(tx);
      if (tx.writes.some((write) => write.kind === 'question')) {
        repo.transaction = transaction;
        entered();
        await reply;
      }
      return result;
    };
    const command = store.commandNamed('CreateQuestion');
    const work = store.dispatch(command, { dealId: id, text: 'Already saving at close' });
    window.finishCloseTestWrite = async () => { release(); return (await work).ok; };
    await ready;
    return typeof local.read('alive')?.[store.windowId] === 'string';
  }, dealId);
}

export async function checkWindowClose(started, { dealId, csv }, say) {
  const { app, page } = await started();
  const draft = '  Draft after the refused close.\nExact second line.  ';
  const field = page.locator('#hask');
  await controlCheckpoints(app, false);
  await openImport(page, dealId);
  if (await page.locator('#im-file').count()) await page.setInputFiles('#im-file', csv);
  await page.waitForSelector('.immap');
  await closeImport(page);
  try {
    for (const [refused, choice] of [[['field'], ''], [['import'], '2'], [['field', 'import'], '3']]) {
      await refuseCheckpoints(app, ['field', 'import']);
      await editChoice(page, dealId, choice);
      await field.fill(draft + choice);
      const hadHeartbeat = await holdQuestionWrite(page, dealId);
      await refuseCheckpoints(app, refused);
      const closed = await requestClose(app);
      const attempts = await app.evaluate(() => globalThis.checkpointAttempts);
      const live = await page.evaluate(async (id) => {
        const beating = typeof store.services.local.read('alive')?.[store.windowId] === 'string';
        const finished = await window.finishCloseTestWrite();
        const write = await store.dispatch(store.commandNamed('CreateQuestion'), { dealId: id, text: 'After refusal' });
        return beating && finished && write.ok;
      }, dealId);
      say(`native-close-veto-${refused.join('-')}`, !closed && hadHeartbeat && live
        && attempts.includes('field') && attempts.includes('import') && await field.inputValue() === draft + choice);
    }
    await requestClose(app);
    const notices = await page.evaluate(() => store.get().ui.toasts
      ?.filter((notice) => notice.text.includes('Try closing again.')).length);
    say('native-close-repeated-refusal-keeps-one-notice', notices === 1, JSON.stringify(notices));
    await field.fill(draft);
    await refuseCheckpoints(app, []);
    const exiting = page.waitForEvent('close');
    // The app can exit before the evaluation result makes it back to Playwright.
    const retry = requestClose(app).catch(() => undefined);
    await exiting;
    await retry;
  } finally {
    if (!page.isClosed()) {
      await app.evaluate(() => globalThis.restoreCheckpointTest());
      await app.close();
    }
  }
  const reopened = await started();
  try {
    say('native-close-retry-keeps-exact-draft', await reopened.page.inputValue('#hask') === draft);
    await openImport(reopened.page, dealId);
    const restored = await reopened.page.locator('[data-immap="askedBy"]').inputValue();
    say('native-close-retry-keeps-exact-import-choice', restored === '3');
  } finally {
    await reopened.app.close();
  }
}
