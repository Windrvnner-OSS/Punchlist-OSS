import { createDeal } from './createDeal.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const URL = `http://127.0.0.1:${process.env.PUNCHLIST_PORT || 4178}/`;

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
  await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
  return { ctx, page };
}
export const newDeal = async (page, name, folder = '') => {
  await createDeal(page, name, folder ? [folder] : []);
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
export function transferFiles() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dil-transfer-'));
  const file = (name, content) => {
    const output = path.join(tmp, name);
    fs.writeFileSync(output, content);
    return output;
  };
  return { tmp, file };
}
