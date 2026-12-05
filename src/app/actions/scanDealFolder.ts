import { z } from 'zod';
import { ok } from '../../domain/result';
import { defineAction, dealMissing } from '../action';
import { overlap } from '../commands/deals';
import { folderListed, guessLabel } from '../dealFolders';
import { likelyTwin } from '../dupes';
import type { Store } from '../store';

export async function scanFolderPaths(store: Store, paths: string[]) {
  const folders: { path: string; label: string; files: number; size: string }[] = [];
  for (const path of paths) {
    const scan = await store.services.docs.scanFolder(path);
    if (!scan.ok) return scan;
    folders.push({ path, label: guessLabel(path), ...scan.value });
  }
  return ok(folders);
}

export async function findRoomTwin(store: Store, paths: string[], dealId?: string) {
  const state = store.get();
  const otherDeals = Object.keys(state.deals).filter((id) => id !== dealId);
  if (!otherDeals.length || !paths.length || !store.services.docs.sameRoom) return ok(undefined);
  const matches = await store.services.docs.sameRoom(paths, otherDeals);
  if (!matches.ok) return matches;
  return ok(likelyTwin(state, { name: '' }, matches.value)?.room);
}

export const ScanDealFolder = defineAction({
  name: 'ScanDealFolder',
  description: 'Preview typed data room paths without saving them',
  confirms: false,
  input: z.strictObject({
    dealId: z.string().min(1).optional().describe('The existing deal to compare against, if any'),
    paths: z.array(z.string().min(1)).min(1).describe('Data room folder paths to read'),
  }),
  run: async (store, { dealId, paths }) => {
    const missing = dealId && dealMissing(store, dealId);
    if (missing) return missing;
    const scanned = await scanFolderPaths(store, paths);
    if (!scanned.ok) return scanned;
    const current = dealId ? store.get().deals[dealId]?.folders ?? [] : [];
    const rows = [];
    for (const folder of scanned.value) {
      const twin = await findRoomTwin(store, [folder.path], dealId);
      if (!twin.ok) return twin;
      const over = overlap(current, folder);
      rows.push({
        ...folder,
        alreadyListed: folderListed(current, folder.path),
        ...(over ? { overlap: over } : {}),
        ...(twin.value ? { twin: twin.value } : {}),
      });
    }
    return ok(rows);
  },
});
