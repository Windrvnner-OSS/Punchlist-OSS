/** Start indexing a deal's folders, handing back whether the start was taken. */
import { z } from 'zod';
import { fail, invalid, ok, rejected, type Result } from '../../domain/result';
import type { Deal, Folder } from '../../domain/model';
import { windowsPath } from '../../domain/sheets';
import { dealMissing, defineAction } from '../action';
import { beginIndexing, foldersToResume } from '../indexing';
import { settled } from '../settled';
import type { Store } from '../store';

/** The deal's folders at these paths (matched as the window matches them), or the first path it does not have. */
function chosenFolders(deal: Deal, paths: string[]): Result<Folder[]> {
  const byPath = new Map(deal.folders.map((folder) => [windowsPath(folder.path), folder]));
  const chosen: Folder[] = [];
  for (const path of paths) {
    const folder = byPath.get(windowsPath(path));
    if (!folder) return fail(invalid(`${path} is not a folder of this deal`, { folders: path }));
    chosen.push(folder);
  }
  return ok(chosen);
}

/** Indexing starts only on a deal being indexed; a ready deal finds its new documents by a look. */
const NOT_INDEXING = 'The deal is not being indexed; new documents in a ready deal are found with LookForNewDocuments';

/** The start of the run: a start that throws is a failed result; `undefined` means the deal went while asked. */
async function startRun(store: Store, dealId: string, folders: Folder[]): Promise<Result<unknown>> {
  return settled(async () => (await beginIndexing(store, dealId, folders)) ?? ok(undefined));
}

export const IndexDeal = defineAction({
  name: 'IndexDeal',
  description: 'Start indexing the folders of a deal. When the start is refused, the app tries again by itself, '
    + 'further apart each time, as it does for a person\'s start, and the refusal is returned',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal whose folders to index'),
    folders: z.array(z.string().min(1)).min(1).optional()
      .describe('Paths of the deal\'s folders to index; the folders not finished, or all of them, when left out'),
  }),
  run: async (store: Store, input): Promise<Result<{ started: true }>> => {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    const deal = store.get().deals[input.dealId];
    if (deal.stage !== 'indexing') return fail(rejected(NOT_INDEXING));
    const chosen = input.folders ? chosenFolders(deal, input.folders) : ok(foldersToResume(store, deal));
    if (!chosen.ok) return chosen;
    if (!chosen.value.length) return fail(invalid('The deal has no folders to index', { folders: '' }));
    const begun = await startRun(store, input.dealId, chosen.value);
    if (!begun.ok) return begun;
    return dealMissing(store, input.dealId) ?? ok({ started: true as const });
  },
});
