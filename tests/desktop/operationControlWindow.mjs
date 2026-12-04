// Drive the shipped renderer with a durable interruption whose projected input is stale (#1739).
export async function checkOperationControls(page, dealId, say) {
  const fixture = await page.evaluate(async (id) => {
    const question = Object.values(store.get().questions).find((entry) => entry.dealId === id);
    const opId = store.services.ids.next('op');
    const input = { dealId: id, questionId: question.id, status: 'closed' };
    const operation = {
      id: opId, dealId: id, command: 'SetQuestionStatus', state: 'interrupted',
      startedAt: store.services.clock.now(), targets: [question.id], input, baseRevs: { [question.id]: question.rev },
    };
    const marked = { ...operation, input: { ...input, confirmationRequired: true } };
    const saved = await store.services.repo.transaction({
      writes: [{ kind: 'op', id: opId, data: marked, expectedRev: null }],
    });
    if (!saved.ok) throw new Error(saved.error.message);
    const state = store.get();
    store.set({ ...state, ops: { ...state.ops, [opId]: operation } });
    return { operation, revision: saved.value[opId], original: question.status };
  }, dealId);
  const { operation, original } = fixture;
  const notice = page.locator(`#interrupted-${operation.id}`);
  await notice.getByRole('button', { name: 'Retry' }).click();
  await page.getByText('This action needs a new confirmation', { exact: true }).first().waitFor();
  const unchanged = await page.evaluate(({ input }) => store.get().questions[input.questionId].status, operation);
  say('window-retry-reads-durable-confirmation', unchanged === original);
  await page.evaluate(async ({ operation, revision }) => {
    const result = await store.services.repo.transaction({
      writes: [{ kind: 'op', id: operation.id, data: operation, expectedRev: revision }],
    });
    if (!result.ok) throw new Error(result.error.message);
  }, fixture);
  await notice.getByRole('button', { name: 'Retry' }).click();
  await page.waitForFunction((id) => store.get().ops[id]?.state === 'succeeded', operation.id);
  const edited = await page.evaluate(({ input }) => store.get().questions[input.questionId].status, operation);
  say('window-retry-keeps-original-operation', edited === operation.input.status);
  await page.locator('#toast').getByRole('button', { name: 'Undo' }).click();
  await page.waitForFunction(([id, expected]) => store.get().questions[id]?.status === expected, [
    operation.input.questionId, original,
  ]);
  say('window-notice-undoes-retained-write', true);
  await checkDiscard(page, operation, say);
}

async function checkDiscard(page, interruption, say) {
  const opId = await page.evaluate(async (record) => {
    const id = store.services.ids.next('op');
    const operation = { ...record, id };
    const saved = await store.services.repo.transaction({
      writes: [{ kind: 'op', id, data: operation, expectedRev: null }],
    });
    if (!saved.ok) throw new Error(saved.error.message);
    const state = store.get();
    store.set({ ...state, ops: { ...state.ops, [id]: operation } });
    return id;
  }, interruption);
  const discard = page.locator(`#interrupted-${opId}`).getByRole('button', { name: 'Discard' });
  await discard.click();
  await page.locator('#ask-keep').click();
  const stayed = await page.evaluate((id) => store.get().ops[id]?.state === 'interrupted', opId);
  await discard.click();
  await page.locator('#ask-go').click();
  await page.waitForFunction((id) => store.get().ops[id]?.state === 'discarded', opId);
  say('window-discard-requires-confirmation', stayed);
}

// #1739: Hold the real reload to exercise an old window after the new backend has started.
export async function checkFolderControlHandoff(app, page, folder, dealId, say) {
  const opId = await interruptedStatus(page, dealId);
  await app.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const reload = contents.reload.bind(contents);
    contents.testReload = reload;
    contents.reload = () => {};
  });
  const moved = await page.evaluate((target) => window.punchlist.call('place', 'use', [target]), folder);
  try {
    const pending = page.locator(`#interrupted-${opId}`);
    await pending.getByRole('button', { name: 'Retry' }).click();
    const message = 'The app’s backend could not be reached.';
    await page.waitForFunction(() => {
      const text = document.querySelector('#toast')?.textContent;
      return text?.includes('backend could not be reached') || text?.includes('saved action is no longer available');
    });
    const toast = await page.locator('#toast').textContent();
    say('old-window-cannot-retry-on-replacement', moved.ok && toast.includes(message), toast);
    say('old-window-keeps-interrupted-action', await pending.count() === 1);
  } finally {
    const reloaded = page.waitForEvent('load');
    await app.evaluate(({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      contents.reload = contents.testReload;
      delete contents.testReload;
      contents.reload();
    });
    await reloaded;
  }
  await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
  const active = await page.evaluate((id) => ({
    hasControl: Boolean(document.getElementById(`interrupted-${id}`)),
    hasAction: Boolean(store.get().ops[id]),
  }), opId);
  say('replacement-window-has-no-old-controls', !active.hasControl && !active.hasAction);
  return moved;
}

async function interruptedStatus(page, dealId) {
  return page.evaluate(async (id) => {
    const state = store.get();
    const question = Object.values(state.questions).find((entry) => entry.dealId === id);
    const opId = store.services.ids.next('op');
    const operation = {
      id: opId, dealId: id, command: 'SetQuestionStatus', state: 'interrupted',
      startedAt: store.services.clock.now(), targets: [question.id],
      input: { dealId: id, questionId: question.id, status: 'closed' },
    };
    const saved = await store.services.repo.transaction({
      writes: [{ kind: 'op', id: opId, data: operation, expectedRev: null }],
    });
    if (!saved.ok) throw new Error(saved.error.message);
    store.set({ ...state, ops: { ...state.ops, [opId]: operation } });
    return opId;
  }, dealId);
}

// #1739: Operation controls attach only after the backend opens a folder.
export async function checkBeforeFolder(page, say) {
  const beforeFolder = await page.evaluate(async () => ({
    store: Boolean(window.store), repo: Boolean((await window.punchlist.describe()).repo),
  }));
  say('before-folder-no-operation-session', !beforeFolder.store && !beforeFolder.repo);
}

// The reload can destroy the window context before the folder switch returns its result.
export async function useFolder(page, folder) {
  const reloaded = page.waitForEvent('load', { timeout: 15000 });
  const switched = await page.evaluate((target) => window.punchlist.call('place', 'use', [target]), folder)
    .catch((error) => {
      if (/context was destroyed/i.test(String(error?.message))) return { ok: true };
      throw error;
    });
  await reloaded;
  return switched;
}
