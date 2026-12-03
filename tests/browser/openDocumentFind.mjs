/** Opens Find with the shortcut and waits for the pill's mount effect to focus its field. */
export async function openDocumentFind(page) {
  await page.keyboard.press('Control+f');
  await page.waitForSelector('.docfind #doc-find:focus', { timeout: 45000 });
}
