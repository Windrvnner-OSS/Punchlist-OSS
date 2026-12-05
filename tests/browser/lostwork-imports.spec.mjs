import { waitForKeptImport } from './savedState.mjs';
import { launchChrome } from './chrome.mjs';
import { openOnFindings } from './landing.mjs';
import { dealOnFindings, open as openPage, URL } from './lostworkSetup.mjs';

const results = [];
const say = (id, ok, note = '') => {
  results.push([id, ok]);
  console.log(ok ? 'PASS' : 'FAIL', id, note);
};
const browser = await launchChrome();
openOnFindings(browser);
const open = () => openPage(browser);

try {
  {
    // a kept import this build cannot use opens as a new import rather than not at all; a failed import keeps
    // the check marks as they were when it failed, and they are not open to change while it runs
    const { ctx, page } = await open();
    await page.click('#fr-new');
    await page.fill('#nd-name', 'Broken');
    await page.click('#nd-create');
    await page.waitForSelector('.dtabs');
    const id = await page.evaluate(() => Object.values(store.get().deals)[0].id);
    const title = 'Change of control definition omits the sponsor fund vehicles';
    const body = ['Change of control definition', 'Omits the sponsor fund vehicles'];
    await page.evaluate(
      async ({ dealId, title, body }) => {
        await store.dispatch(
          store.commandNamed('CreateFinding'),
          { dealId, title, workstream: 'Legal', body },
          { quiet: true },
        );
      },
      { dealId: id, title, body },
    );
    // stored values of a shape this build does not read: points with no words
    await page.evaluate(
      (d) =>
        new Promise((done) => {
          const r = indexedDB.open('dil-kept-imports', 1);
          r.onsuccess = () => {
            const tx = r.result.transaction('parts', 'readwrite');
            const os = tx.objectStore('parts');
            os.put({ doc: { doc: 'list.pdf', docId: 'x' }, points: [{}] }, [`issues:${d}`, 'list']);
            os.put(new Set(), [`issues:${d}`, 'kept']);
            tx.oncomplete = done;
          };
        }),
      id,
    );
    await page.reload();
    await page.waitForSelector('.dtabs');
    await page.goto(URL + '#deal-' + id);
    await page.waitForSelector('#f-more');
    await page.click('#f-more');
    await page.click('#f-import');
    const il = await page.waitForSelector('#il-drop', { timeout: 3000 }).then(
      () => true,
      () => false,
    );
    say(
      'a kept import this build cannot use opens as a new import',
      il && !page.errors.length,
      JSON.stringify({ il, errors: page.errors }),
    );
    // #171: an import compares the whole finding, including its later paragraphs.
    await page.evaluate((title) => {
      const ai = store.services.ai;
      const issuesList = ai.issuesList.bind(ai);
      ai.issuesList = (input) => {
        window.__findingTextSent = input.findings.find((finding) => finding.title === title)?.text;
        return issuesList(input);
      };
    }, title);
    const list = `Comments\n1. ${title}\n2. Fees letter is not yet agreed`;
    await page.setInputFiles('#il-file', {
      name: 'Lender counsel comments.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(list),
    });
    await page.waitForSelector('#il-raised');
    const sent = await page.evaluate(() => window.__findingTextSent);
    say('#171 an issues-list import sends every paragraph of a finding', sent === body.join('\n\n'), sent);
    // a failed import keeps the check marks as they then are, across a reload
    await page.click('#il-raised .keep input');
    await page.evaluate(() => {
      const was = store.dispatch.bind(store);
      store.dispatch = async (c, ...a) => {
        if (c === store.commandNamed('ImportIssuesList')) {
          await new Promise((r) => setTimeout(r, 800));
          return { ok: false, error: { kind: 'failed', message: 'the folder could not be written' } };
        }
        return was(c, ...a);
      };
    });
    await page.click('#il-go');
    await page.waitForSelector('#il-raised .keep input:disabled', { timeout: 2000 }).catch(() => {});
    const whileImporting = await page.evaluate(
      () => document.querySelector('#il-raised .keep input').disabled,
    );
    await page.waitForFunction(() => /Couldn’t import/.test(document.querySelector('#il-line').textContent));
    await waitForKeptImport(page, `issues:${id}`, { kept: { size: 1 } });
    await page.reload();
    await page.waitForSelector('#f-more');
    await page.click('#f-more');
    await page.click('#f-import');
    await page.waitForSelector('#il-raised');
    const kept = await page.isChecked('#il-raised .keep input');
    say(
      'a failed import keeps its check marks, which cannot change while it runs',
      whileImporting && kept,
      JSON.stringify({ whileImporting, kept }),
    );
    say('no page errors', !page.errors.length, JSON.stringify(page.errors));
    await ctx.close();
  }
} finally {
  await browser.close();
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
