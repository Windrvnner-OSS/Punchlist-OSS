import { z } from 'zod';
import { ok } from '../../domain/result';
import { defineAction, dealMissing } from '../action';
import { overlap } from '../commands/deals';
import { folderListed, guessLabel } from '../dealFolders';
import { likelyTwin } from '../dupes';
import type { State } from '../state';
import { DataRoomFolderPath } from '../folderInput';
import type { RoomMatch } from '../../ports';
import type { Store } from '../store';

async function scanFolderPaths(store: Store, paths: string[]) {
  const folders: { path: string; label: string; files: number; size: string }[] = [];
  for (const path of paths) {
    const scan = await store.services.docs.scanFolder(path);
    if (!scan.ok) return scan;
    folders.push({ path, label: guessLabel(path), ...scan.value });
  }
  return ok(folders);
}

async function findRoomTwin(store: Store, paths: string[], dealId?: string) {
  const state = store.get();
  const otherDeals = Object.keys(state.deals).filter((id) => id !== dealId);
  if (!otherDeals.length || !paths.length || !store.services.docs.sameRoom) return ok(undefined);
  const matches = await store.services.docs.sameRoom(paths, otherDeals);
  if (!matches.ok) return matches;
  return ok(likelyTwin(state, { name: '' }, matches.value)?.room);
}

/**
 * How much of the likely duplicate's data room the new folders hold, when that deal was not found by its data room
 * (a complete match already says). Asked only once a twin exists, so a partial overlap never makes one (#1739).
 */
export async function overlapOfTwin(
  store: Store,
  input: { name: string; counterparty?: string },
  paths: string[],
  room?: RoomMatch,
) {
  const state: Pick<State, 'deals'> = store.get();
  const twin = likelyTwin(state, input, room ? [room] : []);
  if (!twin || twin.room || !paths.length || !store.services.docs.roomOverlap) return ok(undefined);
  return store.services.docs.roomOverlap(paths, twin.deal.id);
}

export async function prepareTypedFolders(
  store: Store, folders: { path: string; label?: string }[], dealId?: string,
) {
  const paths = folders.map(({ path }) => path);
  const checked = store.services.docs.checkFolderPaths?.(paths);
  if (checked && !checked.ok) return checked;
  const scanned = await scanFolderPaths(store, paths);
  if (!scanned.ok) return scanned;
  const room = await findRoomTwin(store, paths, dealId);
  if (!room.ok) return room;
  return ok({
    folders: scanned.value.map((folder, index) => ({ ...folder, label: folders[index].label ?? folder.label })),
    room: room.value,
  });
}

export const ScanDealFolder = defineAction({
  name: 'ScanDealFolder',
  description: 'Preview typed data room paths without saving them',
  confirms: false,
  input: z.strictObject({
    dealId: z.string().min(1).optional().describe('The existing deal to compare against, if any'),
    paths: z.array(DataRoomFolderPath).min(1).describe('Data room folder paths to read'),
  }),
  run: async (store, { dealId, paths }) => {
    const missing = dealId && dealMissing(store, dealId);
    if (missing) return missing;
    const prepared = await prepareTypedFolders(store, paths.map((path) => ({ path })), dealId);
    if (!prepared.ok) return prepared;
    const { folders, room } = prepared.value;
    const current = dealId ? store.get().deals[dealId]?.folders ?? [] : [];
    return ok(folders.map((folder) => {
      const over = overlap(current, folder);
      return {
        ...folder,
        alreadyListed: folderListed(current, folder.path),
        ...(over ? { overlap: over } : {}),
        ...(room ? { twin: room } : {}),
      };
    }));
  },
});
