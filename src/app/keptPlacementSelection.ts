import { keptRowTaken, unplacedKeptCount } from './qaLogFile';
import type { Store } from './store';
import { windowCatalog } from './windowCatalog';
import type { KeptLogDialog } from './windowKeptLog';

// #1739: A placement receipt answers with the latest selections, even before the screen redraws.
export function keptPlacementSelection(asks: KeptLogDialog['asks']) {
  let choices = asks.map<number | undefined>(() => undefined);
  return {
    current: () => choices,
    pick(edit: number, target: number) {
      if (keptRowTaken(asks, choices, edit, target)) return choices;
      choices = choices.map((choice, index) => index === edit ? target : choice);
      return choices;
    },
    submitted() {
      if (!unplacedKeptCount(choices)) return choices as number[];
    },
  };
}

export async function answerKeptPlacement(store: Store, receipt: string, choices: number[] | null | undefined) {
  if (choices === undefined) return;
  const result = await windowCatalog(store).confirm(receipt, choices
    ? { kind: 'placeKept', choices } : { kind: 'cancel' });
  if (!result.ok) store.toast(result.error.message, 'warn');
}
