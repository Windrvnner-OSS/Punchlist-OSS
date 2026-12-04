import { initialDealFromHash } from './dealUi';
import type { Store } from './store';
import { folderAdmission } from './folderReplacement';
import { savePreferenceChange } from './windowPreferences';

function visibleGroup(store: Store) {
  const { boot, deals, ui: { route } } = store.get();
  const dealId = 'dealId' in route ? route.dealId : undefined;
  const group = boot.stage === 'ready' && dealId ? deals[dealId]?.group : undefined;
  return { dealId, group };
}

/** The opening address's explicit fold counts once. Navigation and group moves open the destination group. */
export function followRailPreferences(store: Store, openingHash: string) {
  let openingDeal = initialDealFromHash(openingHash);
  let previous = visibleGroup(store);
  let active = true;
  const follow = () => {
    const current = visibleGroup(store);
    const { dealId, group } = current;
    if (previous.dealId === dealId && previous.group === group) return;
    previous = current;
    if (!group) return;
    const reopened = dealId === openingDeal;
    openingDeal = null;
    queueMicrotask(() => {
      if (!active || previous !== current || store.quiescing || folderAdmission(store)) return;
      const expanded = store.get().prefs.railOpen[group];
      if (expanded || (reopened && expanded === false)) return;
      // A stale bridged revision can reveal a fold that the opening window hadn't received yet.
      savePreferenceChange(store, ({ railOpen }) =>
        reopened && railOpen[group] === false ? {} : { railOpen: { ...railOpen, [group]: true } });
    });
  };
  const stop = store.subscribe(follow);
  return () => {
    active = false;
    stop();
  };
}
