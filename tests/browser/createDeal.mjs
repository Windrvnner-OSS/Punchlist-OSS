export const REPORTS_FOLDER = 'C:/Deals/Proseware/reports';

/** Seed a deal without using a window form, then open it at the configured landing page. */
/** `quiet: false` keeps the "created" notice, as a person creating a deal sees it. */
export async function createDeal(page, name, paths = [], details = {}, { quiet = true } = {}) {
  await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
  return page.evaluate(async ({ name, paths, details, quiet }) => {
    const store = window.store;
    const folders = [];
    for (const path of paths) {
      const scan = await store.services.docs.scanFolder(path);
      if (!scan.ok) throw new Error(scan.error.message);
      folders.push({ path, label: path.split(/[\\/]/).filter(Boolean).at(-1), ...scan.value });
    }
    const input = { name, folders, ...(paths.length ? { indexHere: true } : {}), ...details };
    const result = await store.dispatch(store.commandNamed('CreateDeal'), input, { quiet });
    if (!result.ok) throw new Error(result.error.message);
    const state = store.get();
    const operation = state.ops[result.value.opId];
    const dealId = Object.keys(operation.resultRevs ?? {}).find((id) => state.deals[id]);
    if (!dealId) throw new Error('CreateDeal did not return a deal');
    const landing = state.prefs.landing;
    location.hash = (landing === 'findings' ? 'deal' : landing) + '-' + dealId;
    return dealId;
  }, { name, paths, details, quiet });
}
