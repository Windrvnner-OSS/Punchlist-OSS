/**
 * A deal deleted on another PC while this PC had changes to it that the deleting PC had not seen.
 * The delete stands everywhere, and this PC keeps everything it had of the deal as a new deal, "<name> (recovered)", in the
 * person's list, with a notice that stays until it is closed, saying who deleted the original. Whether to keep the copy
 * or delete it is the person's to decide; nothing here asks.
 *
 * The backend finds such deals (SyncState.unseen) and makes the copy (Repository.recover). This file names the copy, says
 * so, moves a page left open on the deleted deal to the copy, carries the deal's conversations over, and starts indexing
 * the copy's folders, as a new deal with folders does.
 */
import { samePerson } from '../domain/names';
import type { Store } from './store';
import type { SyncState } from '../ports';
import { cleanName, DEAL_NAME_MAX } from './commands/deals';
import { startIndexing } from './indexing';
import { hashOfRoute } from './routeHash';
import type { State } from './state';

const SUFFIX = ' (recovered)';
/** the copy's name: the deal's own, cut so that the suffix fits in a deal's longest name */
export const recoveredName = (name: string) => `${cleanName(name || 'Deal').slice(0, DEAL_NAME_MAX - SUFFIX.length).trim()}${SUFFIX}`;
/** a copy's name as [the deal's own, " (recovered)"], so a heading short of room shortens the first and always shows the second; else [name, ''] */
export const recoveredParts = (name: string): [string, string] => (name.endsWith(SUFFIX) && name.length > SUFFIX.length ? [name.slice(0, -SUFFIX.length), SUFFIX] : [name, '']);

/** deals being kept now, so two looks at the shared folder close together make one copy */
const busy = new WeakMap<Store, Set<string>>();
/** a copy that could not be made just now is tried again after this long, by itself */
const AGAIN_MS = 30_000;
const tried = new WeakMap<Store, Map<string, number>>();
/** the notice showing for a copy that could not be made, by deal, so a second failure replaces it */
const failedNotices = new WeakMap<Store, Map<string, number>>();

/**
 * What the notice says: who deleted the deal, and that a copy is kept here (the copy, "<name> (recovered)", is in the list
 * beside it). Short, since a notice is one line of 400px; a longer one is shortened, whole on hover.
 */
export function recoveredNotice(u: { name: string; by: string; from: string }, me: string | undefined): string {
  const deleted = u.by && !samePerson(u.by, me)
    ? `${u.by} deleted ${u.name}`
    : `${u.name} was deleted on ${u.from}`;
  return `${deleted} · a copy is kept here`;
}

/** Keep each deal the backend lists as deleted elsewhere with changes here it had not seen. Called whenever the sync state is read. */
export async function keepUnseen(store: Store, unseen: NonNullable<SyncState['unseen']>): Promise<void> {
  const state = store.get();
  const recover = store.services.repo.recover?.bind(store.services.repo);
  if (!recover || state.boot.stage !== 'ready' || !state.user) return;
  const mine = busy.get(store) ?? new Set<string>();
  busy.set(store, mine);
  const when = tried.get(store) ?? new Map<string, number>();
  tried.set(store, when);
  for (const deal of unseen) {
    if (mine.has(deal.dealId) || store.now() - (when.get(deal.dealId) ?? -Infinity) < AGAIN_MS) continue;
    mine.add(deal.dealId);
    when.set(deal.dealId, store.now());
    try {
      await keepUnseenDeal(store, deal, recover, state.user.name);
    } finally {
      mine.delete(deal.dealId);
    }
  }
}

type UnseenDeal = NonNullable<SyncState['unseen']>[number];
type Recover = NonNullable<Store['services']['repo']['recover']>;

async function keepUnseenDeal(store: Store, deal: UnseenDeal, recover: Recover, person: string) {
  // A recovered deal leaves the sync list, so retry a refused history read before making the copy.
  const conversations = await store.loadConversations();
  const result = conversations.ok
    ? await recover(deal.dealId, { name: recoveredName(deal.name), person })
    : conversations;
  updateRecoveryNotice(store, deal, result.ok);
  if (!result.ok) {
    store.after(AGAIN_MS, () => store.refreshSync(), true);
    return;
  }
  await store.tookCopy(deal.dealId, result.value.dealId, result.value.ids);
  const copy = store.get().deals[result.value.dealId];
  // #1739: Register the kept notice separately from its window presentation.
  store.keepNotice({ text: recoveredNotice(deal, store.get().user?.name), glyph: 'warn' });
  if (copy?.folders.length) store.track(startIndexing(store, copy.id, copy.folders));
}

function updateRecoveryNotice(store: Store, deal: UnseenDeal, recovered: boolean) {
  const notices = failedNotices.get(store) ?? new Map<string, number>();
  failedNotices.set(store, notices);
  const previous = notices.get(deal.dealId);
  if (recovered) {
    if (previous !== undefined) {
      store.dismissToast(previous);
      notices.delete(deal.dealId);
    }
    return;
  }
  // The records stay in the shared folder while recovery tries again.
  if (previous === undefined) {
    const text = `Couldn’t keep your changes to ${deal.name || 'a deleted deal'} yet · trying again`;
    notices.set(deal.dealId, store.toast(text, 'warn', undefined, 'stays'));
  }
}

/** A page's address on the deleted deal, moved to the same page of its copy: every id in it that the copy renamed. */
export const movedHash = (hash: string, ids: Record<string, string>) => hash.split('-').map((part) => ids[part] ?? part).join('-');

/** The address of the open page, moved to the same page of the copy. */
export const movedRouteHash = (route: State['ui']['route'], ids: Record<string, string>) =>
  movedHash(hashOfRoute(route), ids);
