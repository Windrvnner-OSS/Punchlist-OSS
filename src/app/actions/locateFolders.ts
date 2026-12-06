import { z } from 'zod';
import { fail, notFound, ok, rejected } from '../../domain/result';
import { windowsPath } from '../../domain/sheets';
import { dealMissing, defineAction } from '../action';
import { DataRoomFolderPath } from '../folderInput';
import { startIndexing } from '../indexing';
import { refreshMissingFolders } from '../relink';
import type { Store } from '../store';

async function missingRows(store: Store, dealId: string) {
  const missing = dealMissing(store, dealId);
  if (missing) return missing;
  const dealIds = Object.keys(store.get().deals);
  const search = await store.services.docs.findFolders(dealIds);
  if (!search.ok) return search;
  const { tops, empty = [] } = search.value;
  return ok(tops.flatMap(({ top, folders }) => folders.filter((folder) => folder.dealId === dealId).map((row) => ({
    ...row,
    top,
    reason: empty.some((entry) => entry.dealId === dealId && entry.folder === row.folder) ? 'empty' : 'missing',
    candidates: [],
  }))));
}

const dealIdInput = z.string().min(1).describe('The deal whose folders are being located');
const pathInput = z.string().min(1).describe('The folder path recorded on the deal');

export const MissingFolders = defineAction({
  name: 'MissingFolders',
  description: 'List missing and empty folders on a deal',
  confirms: false,
  input: z.strictObject({ dealId: dealIdInput }),
  run: (store, { dealId }) => missingRows(store, dealId),
});

export const LocateDealFolder = defineAction({
  name: 'LocateDealFolder',
  description: 'Find a local copy of a missing deal folder without saving its location',
  confirms: false,
  input: z.strictObject({ dealId: dealIdInput, folder: pathInput, path: DataRoomFolderPath }),
  async run(store, { dealId, folder, path }) {
    const checked = store.services.docs.checkFolderPaths?.([path]);
    if (checked && !checked.ok) return checked;
    const rows = await missingRows(store, dealId);
    if (!rows.ok) return rows;
    const row = rows.value.find((candidate) => windowsPath(candidate.folder) === windowsPath(folder));
    if (!row) return fail(notFound('Missing or empty deal folder not found', folder));
    const found = await store.services.docs.locateTop(Object.keys(store.get().deals), row.top, path);
    if (!found.ok) return found;
    return ok({ reason: row.reason, candidates: found.value });
  },
});

export const UseLocatedFolders = defineAction({
  name: 'UseLocatedFolders',
  description: 'Apply located paths on this PC and index those folders',
  confirms: false,
  input: z.strictObject({
    dealId: dealIdInput,
    placements: z.array(z.strictObject({ folder: pathInput, local: DataRoomFolderPath })).min(1)
      .describe('Recorded folder paths and their selected local copies'),
  }),
  async run(store, { dealId, placements }) {
    const current = store.get().deals[dealId]?.folders;
    if (!current) return fail(notFound('Deal not found', dealId));
    const folders = new Map(current.map((folder) => [windowsPath(folder.path), folder]));
    const selected = [];
    const seen = new Set<string>();
    for (const { folder, local } of placements) {
      const key = windowsPath(folder);
      const recorded = folders.get(key);
      if (!recorded) {
        return fail({ kind: 'conflict', message: 'Deal folder is no longer on the deal', recordId: folder });
      }
      if (seen.has(key)) return fail(rejected(`Deal folder is listed twice: ${folder}`));
      seen.add(key);
      selected.push({ folder: recorded, local });
    }
    const checked = store.services.docs.checkFolderPaths?.(selected.map(({ local }) => local));
    if (checked && !checked.ok) return checked;
    const results = [];
    const indexed = [];
    for (const { folder, local } of selected) {
      const place = { dealId, folder: folder.path, local };
      const result = await store.services.docs.placeFolders([place]);
      if (result.ok && result.value) indexed.push(folder);
      results.push({ ...place, placed: result.ok && result.value > 0, ...(!result.ok ? { error: result.error } : {}) });
    }
    if (indexed.length) {
      void startIndexing(store, dealId, indexed);
      await refreshMissingFolders(store);
    }
    return ok(results);
  },
});
