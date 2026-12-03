import { waitForSavedRecord } from './savedState.mjs';

export async function addQuestion(page, text) {
  const previous = await page.evaluate(() => store.get().ui.selectedQuestion);
  await page.click('#qa-add');
  const selected = await page.waitForFunction((previous) => {
    const id = store.get().ui.selectedQuestion;
    return id && id !== previous && !document.querySelector('.det[inert]')
      && !!document.querySelector('.det textarea.qtext') && id;
  }, previous);
  const id = await selected.jsonValue();
  await selected.dispose();
  await page.fill('.det textarea.qtext', text);
  await page.press('.det textarea.qtext', 'Tab');
  await waitForSavedRecord(page, 'question', id, { text });
  await page.waitForFunction(([id, text]) => store.get().questions[id]?.text === text, [id, text]);
  return id;
}
