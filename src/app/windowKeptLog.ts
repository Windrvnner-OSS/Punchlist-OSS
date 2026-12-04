import type { KeptAsk } from '../domain/keptMerge';
import { fail, invalid, ok } from '../domain/result';
import type { ConfirmationRegistry } from './actionConfirmation';
import { validKeptPlacement, type PlaceKept } from './qaLogFile';
import type { Store } from './store';
import { watchWindowDialog } from './windowDialogReceipt';

type KeptRowChoices = Pick<KeptAsk, 'question' | 'cells'> & {
  rows: Pick<KeptAsk['rows'][number], 'row' | 'line'>[];
};

export type KeptLogDialog = {
  kind: 'placeKept'; dealId: string; receipt: string; asks: KeptRowChoices[]; many: boolean;
};

function placementChoices(asks: KeptAsk[]): KeptRowChoices[] {
  return structuredClone(asks.map(({ question, cells, rows }) => ({
    question, cells, rows: rows.map(({ row, line }) => ({ row, line })),
  })));
}

// #1739: The waiting worker and its choices belong to the originating window and log snapshot.
export function windowKeptPlacement(store: Store, dealId: string, confirmations: ConfirmationRegistry): PlaceKept {
  return (asks, current) => new Promise((resolve) => {
    if (store.quiescing || !current()) return resolve(null);
    let close = () => {};
    const finish = (choices: number[] | null) => {
      close();
      resolve(choices);
    };
    const preview = confirmations.publish('placeKept', [], async (answer) => {
      finish(answer.kind === 'placeKept' && current() ? answer.choices : null);
      return ok({ kind: 'action', data: null });
    }, undefined, (answer) => answer.kind === 'placeKept' && validKeptPlacement(asks, answer.choices)
      ? ok(undefined) : fail(invalid('Each kept edit needs its own log row or placement')), () => finish(null));
    if (!preview.ok) return resolve(null);
    const { receipt } = preview.value;
    close = watchWindowDialog(store, confirmations, receipt, current);
    store.ui({
      dialog: { kind: 'placeKept', dealId, receipt, asks: placementChoices(asks), many: asks.length > 1 },
    });
  });
}
