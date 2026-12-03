import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;

/** the stand-in exports CSV (the app itself writes .xlsx through LibreOffice): read it back the way Excel would */
export function readCsvFile(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index++;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
      continue;
    }
    switch (character) {
      case '"':
        quoted = true;
        break;
      case ',':
        row.push(field);
        field = '';
        break;
      case '\r':
      case '\n':
        if (character === '\r' && text[index + 1] === '\n') index++;
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
        break;
      default:
        field += character;
    }
  }
  return rows;
}

export async function fresh(browser, opts = {}) {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 736 },
    acceptDownloads: true,
    ...opts,
  });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  await page.goto(URL);
  await page.waitForSelector('#fr-new, #ov-standing', { timeout: 10000 });
  return { ctx, page };
}
export const newDeal = async (page, name, folder = '') => {
  await page.click('#fr-new, #new-deal');
  await page.waitForSelector('#nd-name, #add-new');
  if (await page.$('#add-new')) await page.click('#add-new');
  await page.fill('#nd-name', name);
  if (folder) {
    await page.click('#nd-paste');
    await page.fill('#nd-path', folder);
    await page.press('#nd-path', 'Enter');
    await page.waitForSelector('.ndrow');
  }
  await page.click('#nd-create');
  await page.waitForSelector('#nd-create', { state: 'detached' });
  await page.waitForSelector('.dtabs');
  return page.evaluate(
    (n) => Object.values(store.get().deals).find((d) => d.name === 'Project ' + n).id,
    name,
  );
};
export const qs = (page, dealId) =>
  page.evaluate(
    (id) =>
      Object.values(store.get().questions)
        .filter((q) => q.dealId === id)
        .sort((a, b) => a.n - b.n)
        .map((q) => ({
          n: q.n,
          text: q.text,
          status: q.status,
          response: q.response,
          received: q.received,
          askedBy: q.askedBy,
        })),
    dealId,
  );
export const focusId = (page) =>
  page.evaluate(
    () => document.activeElement?.id || document.activeElement?.className || document.activeElement?.tagName,
  );

export function transferFiles() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dil-transfer-'));
  const file = (name, content) => {
    const output = path.join(tmp, name);
    fs.writeFileSync(output, content);
    return output;
  };
  return { tmp, file };
}
