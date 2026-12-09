import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Fingerprint } from './fingerprintFile';
import type { Listed } from './documents';
import type { Folder } from '../domain/model';
import { placeKey } from './documentJournal';
import { notedUnless } from '../ports/errorNotes';
import { statKey } from './statKey';

/** #421: Wait once and recheck only files whose fingerprint may need to be learned. */
export async function deferredFiles(
  files: Listed[], known: (file: string) => Fingerprint | undefined, wait: number,
): Promise<Set<string>> {
  const candidates = files.filter((file) => {
    const earlier = known(file.abs);
    return !file.unreadable && (!earlier || statKey(earlier) !== statKey(file));
  });
  const deferred = new Set<string>();
  if (!candidates.length) return deferred;
  await sleep(wait);
  for (let index = 0; index < candidates.length; index += 32) {
    await Promise.all(candidates.slice(index, index + 32).map(async (file) => {
      try {
        if (statKey(await fs.promises.stat(file.abs)) !== statKey(file)) deferred.add(file.abs);
      } catch (error) {
        notedUnless(error, 'rechecking a room file', 'ENOENT');
        deferred.add(file.abs);
      }
    }));
  }
  return deferred;
}

type ListedPlace = { folder: Folder; f: Listed };

/** #421: a change during hashing is deferred just like a change during the settle interval. */
export function deferChangingFile(
  place: ListedPlace,
  state: { deferred: Set<string>; deferredPlaces: ListedPlace[]; deferredFolders: Set<string>; unreadAt: Set<string> },
): void {
  const { folder, f } = place;
  state.deferred.add(f.abs);
  state.deferredPlaces.push(place);
  state.deferredFolders.add(folder.path);
  state.unreadAt.add(placeKey(folder.path, f.rel));
}
