// Run after the desktop build, under a virtual display on Linux. LibreOffice writes and reads the workbook fixture.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  addedAnswer, addedQuestion, book, csv, insertWorkbookNotes, launch, logFolder, prepareFiles, room, seedDeals, server,
} from './qaLogRecoverySetup.mjs';

async function update(page, dealId) {
  await page.evaluate((id) => { location.hash = `#qa-${id}`; }, dealId);
  await page.waitForFunction((id) => store.get().dealLoad[id] === 'loaded', dealId);
  await page.locator('#qa-cols').click();
  await page.getByRole('menuitem', { name: 'Update Q&A Log' }).click();
}

/**
 * Whether the process ended from the kill the test planted. Windows has no signals: a process killed that way
 * ends with exit code 1 and no signal (#1027).
 */
function killedDirectly(code, signal) {
  if (process.platform === 'win32') return code === 1 && signal === null;
  return signal === 'SIGKILL';
}

async function interrupt({ app, page }, dealId, file) {
  const original = path.join(logFolder, file);
  const before = new Set(fs.readdirSync(logFolder));
  await app.evaluate((_, original) => {
    const fs = process.getBuiltinModule('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (source, target) => {
      rename(source, target);
      if (source === original && target.endsWith('.old')) process.kill(process.pid, 'SIGKILL');
    };
  }, original);
  const exit = once(app.process(), 'exit', { signal: AbortSignal.timeout(40_000) });
  const click = update(page, dealId).catch((error) => {
    if (!/closed/i.test(error.message)) throw error;
  });
  const [[code, signal]] = await Promise.all([exit, click]).catch(async (error) => {
    const notices = await page.evaluate(() => store.get().ui.toasts.map((toast) => toast.text)).catch(() => []);
    throw new Error(`The ${path.extname(file)} update did not reach the move. ${notices.join(' ')}`, { cause: error });
  });
  const ended = `code ${code}, signal ${signal}`;
  assert(killedDirectly(code, signal), `the desktop process exits directly after moving the log (${ended})`);
  assert(!fs.existsSync(original));
  const aside = fs.readdirSync(logFolder).find((name) => name.endsWith('.old') && !before.has(name));
  assert(aside);
  return path.join(logFolder, aside);
}

async function ageAsides(app, files) {
  await app.evaluate((_, entries) => {
    const fs = process.getBuiltinModule('node:fs');
    const stat = fs.statSync;
    fs.statSync = (file, options) => {
      const result = stat(file, options);
      const index = entries.indexOf(file);
      if (index >= 0) result.ctimeMs -= index === 0 ? 180_000 : 120_000;
      return result;
    };
  }, files);
}

async function checkRecovery(page, dealId, log) {
  await update(page, dealId);
  const outcome = await page.waitForFunction((id) => {
    const state = store.get();
    const failure = state.ui.toasts.find(({ text }) => text.startsWith('Q&A log not updated'));
    return failure?.text ?? !!state.deals[id]?.qaLogs[0]?.last;
  }, dealId);
  const saved = await outcome.jsonValue();
  assert.equal(saved, true);
  const result = await page.evaluate(({ folder, file, sheet }) =>
    window.punchlist.call('qaLogs', 'read', [{ folder, file }, { sheet, headerRow: 1 }]),
  { folder: logFolder, ...log });
  assert(result.ok, JSON.stringify(result));
  assert.deepEqual(result.value.rows, [['1', log.question, log.answer], ['2', addedQuestion, addedAnswer]]);
}

async function checkMovedResponse(page, dealId) {
  const response = 'The facility was commissioned on May 18.';
  const previousWrite = await page.evaluate(async ({ dealId, response }) => {
    const question = Object.values(store.get().questions).find((row) => row.dealId === dealId && row.n === 1);
    const previous = store.get().deals[dealId].qaLogs[0].last.at;
    const input = { dealId, questionId: question.id, response };
    const result = await store.dispatch(store.commandNamed('SetResponse'), input);
    if (!result.ok) throw new Error(result.error.message);
    return previous;
  }, { dealId, response });
  insertWorkbookNotes();
  await update(page, dealId);
  const outcome = await page.waitForFunction(({ dealId, previousWrite }) => {
    const state = store.get();
    const failure = state.ui.toasts.find(({ text }) => text.startsWith('Q&A log not updated'));
    return failure?.text ?? state.deals[dealId].qaLogs[0].last.at !== previousWrite;
  }, { dealId, previousWrite });
  assert.equal(await outcome.jsonValue(), true);
  const result = await page.evaluate(({ folder, file, sheet }) =>
    window.punchlist.call('qaLogs', 'read', [{ folder, file }, { sheet, headerRow: 1 }]),
  { folder: logFolder, ...book });
  assert(result.ok, JSON.stringify(result));
  assert.deepEqual(result.value.rows[0], ['1', book.question, 'Leave in Notes', response]);
}

async function pickImport(page, source) {
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.id = 'picker-proof';
    document.body.append(input);
  });
  const input = page.locator('#picker-proof');
  await input.setInputFiles(source);
  return input.evaluate((node) => {
    const selected = window.punchlist.pathFor(node.files[0]);
    node.remove();
    return selected;
  });
}

async function checkImportPicker({ app, page }) {
  const source = path.join(logFolder, book.file);
  const read = () => page.evaluate((file) => window.punchlist.call('fs', 'readPath', [file]), source);
  assert.equal((await read()).ok, false);
  const other = app.waitForEvent('window');
  await app.evaluate(({ BrowserWindow }, { url, preload }) => {
    const window = new BrowserWindow({ show: false, webPreferences: { preload, sandbox: true } });
    void window.loadURL(url).catch(() => {});
  }, { url: page.url(), preload: path.resolve('dist-desktop/preload.cjs') });
  const foreign = await other;
  try {
    await foreign.waitForFunction(() => !!window.punchlist);
    assert.equal(await pickImport(foreign, source), source);
    await assert.rejects(foreign.evaluate(() => window.punchlist.describe()), /Refused/);
    assert.equal((await read()).ok, false);
  } finally {
    await foreign.close();
  }
  assert.equal(await pickImport(page, source), source);
  const picked = await read();
  assert(picked.ok, JSON.stringify(picked));
  assert.deepEqual(Buffer.from(picked.value.bytes), fs.readFileSync(source));
  assert.equal((await read()).ok, false);
}

async function checkPickedSave({ app, page }) {
  const output = path.join(room, 'Picked.xlsx');
  await app.evaluate(({ dialog }, file) => {
    const show = dialog.showSaveDialog;
    dialog.showSaveDialog = async (...args) => {
      const name = args[1]?.defaultPath;
      if (name?.endsWith('Cancel picker.xlsx')) return { canceled: true };
      if (name?.endsWith('Picker proof.xlsx')) return { canceled: false, filePath: file };
      return show(...args);
    };
  }, output);
  await app.evaluate((_, file) => {
    const fs = process.getBuiltinModule('node:fs');
    const write = fs.writeFileSync;
    fs.writeFileSync = (target, ...args) => {
      if (target !== file) return write(target, ...args);
      fs.writeFileSync = write;
      throw Object.assign(new Error('Workbook is open'), { code: 'EBUSY' });
    };
  }, output);
  const rows = [['Question', 'Response'], [addedQuestion, addedAnswer]];
  const result = await page.evaluate(async ({ rows, output }) => {
    const call = (service, method, ...args) => window.punchlist.call(service, method, args);
    const formats = [{ label: 'Excel workbook', ext: 'xlsx' }];
    const canceled = await call('fs', 'pickSave', 'Cancel picker', formats);
    const picked = await call('fs', 'pickSave', 'Picker proof', formats);
    const generated = await call('sheets', 'write', 'Picked', rows);
    if (!picked.ok || !picked.value || !generated.ok) throw new Error(JSON.stringify({ picked, generated }));
    const { id, ext } = picked.value;
    const { bytes } = generated.value;
    const pathWrite = await call('fs', 'writePicked', output, bytes);
    const locked = await call('fs', 'writePicked', id, bytes);
    const saved = await call('fs', 'writePicked', id, bytes);
    const repeated = await call('fs', 'writePicked', id, new Uint8Array([0]));
    return { canceled, ext, pathWrite, locked, saved, repeated };
  }, { rows, output });
  assert.deepEqual(result.canceled, { ok: true, value: null });
  assert.equal(result.ext, 'xlsx');
  assert.equal(result.pathWrite.ok, false);
  assert.deepEqual(result.locked, {
    ok: false, error: { kind: 'failed', message: 'Couldn’t save the file · Open elsewhere' },
  });
  assert.deepEqual(result.saved, { ok: true, value: { path: output } });
  assert.equal(result.repeated.ok, false);
  const inspected = await page.evaluate(({ folder, file }) =>
    window.punchlist.call('qaLogs', 'read', [{ folder, file }, { sheet: 'Picked', headerRow: 1 }]),
  { folder: room, file: path.basename(output) });
  assert(inspected.ok, JSON.stringify(inspected));
  assert.deepEqual(inspected.value.columns, rows[0]);
  assert.deepEqual(inspected.value.rows, rows.slice(1));
}

let desktop;
try {
  const original = prepareFiles();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  desktop = await launch(endpoint);
  const [csvDeal, bookDeal] = await seedDeals(desktop.page);
  const first = await interrupt(desktop, csvDeal, csv.file);
  desktop = await launch(endpoint);
  const second = await interrupt(desktop, bookDeal, book.file);
  assert.deepEqual(fs.readFileSync(first), original.get(csv.file));
  assert.deepEqual(fs.readFileSync(second), original.get(book.file));
  assert(!fs.existsSync(path.join(logFolder, csv.file)) && !fs.existsSync(path.join(logFolder, book.file)));

  desktop = await launch(endpoint);
  await ageAsides(desktop.app, [first, second]);
  await checkRecovery(desktop.page, csvDeal, csv);
  await checkRecovery(desktop.page, bookDeal, book);
  await checkMovedResponse(desktop.page, bookDeal);
  await checkImportPicker(desktop);
  console.log('PASS desktop-import-picker-scope');
  await checkPickedSave(desktop);
  console.log('PASS desktop-picked-save-workbook');
  console.log('PASS desktop-qalog-recovery');
} finally {
  await desktop?.app.close().catch(() => undefined);
  server.close();
  fs.rmSync(room, { recursive: true, force: true });
}
