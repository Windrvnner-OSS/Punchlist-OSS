import { samePerson } from '../domain/names';
import type { Folder } from '../domain/model';
import { fail, notFound, type Result } from '../domain/result';
import { windowsPath } from '../domain/sheets';
import { liveFolders } from './indexing';
import type { Store } from './store';

type StartResult = Promise<Result<void> | undefined>;
type Pending = { tail: StartResult; selections: Map<string, StartResult> };
type Starts = { byDeal: Map<string, Pending>; generation: Map<string, number> };

const runtimes = new WeakMap<Store, Starts>();

function starts(store: Store): Starts {
  const current = runtimes.get(store);
  if (current) return current;
  const made = { byDeal: new Map<string, Pending>(), generation: new Map<string, number>() };
  runtimes.set(store, made);
  return made;
}

export function indexGeneration(store: Store, dealId: string): number {
  return starts(store).generation.get(dealId) ?? 0;
}

export function startCommittedIndexing(
  store: Store, dealId: string, folders: Folder[],
  start: (committed: Folder[]) => StartResult, live: () => boolean,
): StartResult {
  const paths = folders.map(({ path }) => windowsPath(path));
  const key = JSON.stringify([...paths].sort());
  const runtime = starts(store);
  const active = runtime.byDeal.get(dealId);
  const selections = active?.selections ?? new Map<string, StartResult>();
  const equivalent = selections.get(key);
  if (equivalent) return equivalent;
  const actor = store.get().user?.name;
  const run = async () => {
    const state = store.get();
    if (!live() || !samePerson(state.user?.name, actor) || !state.deals[dealId]) return undefined;
    const committed = selectFolders(liveFolders(state, state.deals[dealId]), paths);
    if (!committed) return fail(notFound('The folders changed before indexing could start', dealId));
    runtime.generation.set(dealId, indexGeneration(store, dealId) + 1);
    return start(committed);
  };
  const settled = () => {
    selections.delete(key);
    if (!selections.size) runtime.byDeal.delete(dealId);
  };
  const request = (active?.tail ?? Promise.resolve()).then(run, run).finally(settled);
  selections.set(key, request);
  runtime.byDeal.set(dealId, { tail: request, selections });
  return request;
}

function selectFolders(folders: Folder[], paths: string[]): Folder[] | undefined {
  const committed = new Map(folders.map((folder) => [windowsPath(folder.path), folder]));
  const picked: Folder[] = [];
  for (const path of paths) {
    const folder = committed.get(path);
    if (!folder) return;
    picked.push(folder);
  }
  return picked;
}
