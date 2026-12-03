export async function checkIndexingProgress(page, say) {
  await page.waitForFunction(() => Object.keys(store.get().findings).length === 3, null, { timeout: 40000 });
  await page.waitForFunction(() => document.querySelector('#ov-docs .dcrow .rd')?.textContent.endsWith(' read'));
  const progress = await page.evaluate(() => {
    const deal = Object.values(store.get().deals)[0];
    return {
      stage: deal.stage,
      done: deal.folders.every((folder) => folder.indexed === folder.files),
      stalled: !!document.getElementById('ix-stalled'),
      shown: document.querySelector('#ov-docs .dcrow .rd').textContent,
      hasCore: !!document.getElementById('ov-core'),
      live: !!document.querySelector('#ov-docs .fbar .live'),
    };
  });
  say('resume-finishes-and-the-first-pass-runs',
    progress.stage === 'ready' && progress.done && !progress.stalled && /^[\d,]+ of [\d,]+ read$/.test(progress.shown)
    && !progress.hasCore && !progress.live, JSON.stringify(progress));
}
