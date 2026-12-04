import { dealOnFindings, open, URL } from './lostworkSetup.mjs';
import { waitForKeptDraft } from './savedState.mjs';

export async function checkCompositionBlur(browser, say) {
  const { ctx, page } = await open(browser);
  const dealId = await dealOnFindings(page);
  const stored = 'Which agreement applies?';
  const questionId = await page.evaluate(async ([dealId, text]) => {
    await store.dispatch(store.commandNamed('CreateQuestion'), { dealId, text }, { quiet: true });
    return Object.values(store.get().questions).find((question) => question.text === text).id;
  }, [dealId, stored]);
  await page.goto(URL + '#qa-' + dealId);
  await page.waitForSelector('#qa-add');
  await page.evaluate((selectedQuestion) => store.ui({ selectedQuestion }), questionId);
  const field = page.locator('.qpanel textarea.qtext');
  const typed = '契約書を確認してください';
  await field.focus();
  await field.evaluate((box, text) => {
    box.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    box.value = text;
    box.dispatchEvent(new InputEvent('input', { data: text, isComposing: true, bubbles: true }));
    box.dispatchEvent(new CompositionEvent('compositionend', { data: text, bubbles: true }));
    box.blur();
  }, typed);
  await waitForKeptDraft(page, 'edit-field', [{ key: `${questionId}:text`, need: { text: typed } }]);
  const saved = await page.evaluate((id) => store.get().questions[id].text, questionId);
  say('blur-in-the-composition-end-turn-keeps-the-candidate', saved === stored && await field.inputValue() === typed);
  await ctx.close();
}
