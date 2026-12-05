async function controlCheckpoints(app) {
  await app.evaluate(({ ipcMain }) => {
    const channel = 'punchlist:persist';
    const handler = ipcMain.listeners(channel)[0];
    globalThis.checkpointRefusals = [];
    globalThis.checkpointAttempts = [];
    globalThis.restoreCheckpointTest = () => {
      ipcMain.removeAllListeners(channel);
      ipcMain.on(channel, handler);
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
  });
}

async function refuseCheckpoints(app, refusals) {
  await app.evaluate((_electron, kinds) => {
    globalThis.checkpointRefusals = kinds;
    globalThis.checkpointAttempts = [];
  }, refusals);
}

async function openImport(page, dealId) {
  await page.evaluate((id) => { location.hash = '#qa-' + id; }, dealId);
  await page.click('#qa-cols');
  await page.click('#qa-import');
  await page.waitForSelector('.imdlg');
}

async function closeImport(page) {
  await page.keyboard.press('Escape');
  await page.waitForSelector('.imdlg', { state: 'detached' });
}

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
    window.finishCloseTestWrite = async () => {
      release();
      return (await work).ok;
    };
    await ready;
    return typeof local.read('alive')?.[store.windowId] === 'string';
  }, dealId);
}

export const responseBox = '.qpanel [aria-label="Response"]';
export async function openQuestionResponse(page, dealId, picked) {
  await page.evaluate((id) => { location.hash = '#qa-' + id; }, dealId);
  await page.waitForFunction(
    (id) => store.get().dealLoad[id] === 'loaded' && document.querySelector('.qapage'),
    dealId,
  );
  const questionId = await page.evaluate(([id, chosen]) => {
    const question = chosen ?? Object.values(store.get().questions).find((record) => record.dealId === id).id;
    store.ui({ selectedQuestion: question });
    return question;
  }, [dealId, picked]);
  await page.waitForSelector(responseBox);
  return questionId;
}

export async function typeBeforeClose(field, text) {
  await field.evaluate((input, value) => {
    input.focus();
    // Composition pauses autosave. Only the mounted editor's exit captures this value.
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    input.value = value;
    input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
  }, text);
}

async function prepareCloseFixture(page, dealId, csv) {
  const editorQuestion = await page.evaluate(async (id) => {
    const text = 'The question used to verify retaining a mounted response editor at close.';
    const result = await store.dispatch(store.commandNamed('CreateQuestion'), { dealId: id, text });
    if (!result.ok) throw new Error(result.error.message);
    return Object.values(store.get().questions).find((question) => question.dealId === id && question.text === text).id;
  }, dealId);
  await openImport(page, dealId);
  if (await page.locator('#im-file').count()) await page.setInputFiles('#im-file', csv);
  await page.waitForSelector('.immap');
  await closeImport(page);
  return editorQuestion;
}

async function checkVeto(app, page, fixture, refused, choice, say) {
  const { dealId, editorQuestion, draft } = fixture;
  await refuseCheckpoints(app, ['field', 'import']);
  await editChoice(page, dealId, choice);
  await openQuestionResponse(page, dealId, editorQuestion);
  const field = page.locator(responseBox);
  const hadHeartbeat = await holdQuestionWrite(page, dealId);
  await refuseCheckpoints(app, refused);
  await typeBeforeClose(field, draft + choice);
  const firstDraftOnlyInEditor = await page.evaluate((id) => {
    const drafts = store.services.local.read('kept-drafts')?.['edit-field'] ?? [];
    return !drafts.some(([key]) => key === id + ':response') && !store.get().questions[id].response;
  }, editorQuestion);
  if (choice === '') say('native-close-fresh-draft-starts-only-in-mounted-editor', firstDraftOnlyInEditor);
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

export async function checkWindowClose(started, { dealId, csv }, say) {
  const { app, page } = await started();
  const draft = '  Draft from the mounted editor.\nExact second line.  ';
  await controlCheckpoints(app);
  const editorQuestion = await prepareCloseFixture(page, dealId, csv);
  try {
    for (const [refused, choice] of [[['field'], ''], [['import'], '2'], [['field', 'import'], '3']]) {
      await checkVeto(app, page, { draft, dealId, editorQuestion }, refused, choice, say);
    }
    await requestClose(app);
    const notices = await page.evaluate(() => store.get().ui.toasts
      ?.filter((notice) => notice.text.includes('Try closing again.')).length);
    say('native-close-repeated-refusal-keeps-one-notice', notices === 1, JSON.stringify(notices));
    await openQuestionResponse(page, dealId, editorQuestion);
    const field = page.locator(responseBox);
    await typeBeforeClose(field, draft);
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
    await openQuestionResponse(reopened.page, dealId, editorQuestion);
    const field = reopened.page.locator(responseBox);
    say('native-close-retry-keeps-exact-record-draft', await field.inputValue() === draft);
    await openImport(reopened.page, dealId);
    const restored = await reopened.page.locator('[data-immap="askedBy"]').inputValue();
    say('native-close-retry-keeps-exact-import-choice', restored === '3');
  } finally {
    await reopened.app.close();
  }
}
