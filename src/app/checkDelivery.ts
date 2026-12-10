import { ok } from '../domain/result';
import type { CheckDelivery, CheckState } from '../ports';
import { noticeIntentsFor } from './noticeIntents';
import { settled } from './settled';
import type { Store } from './store';

type Save = CheckDelivery['saves'][number];

const deliveryKey = (save: Save) => JSON.stringify([save.stream, save.id, save.effect, save.state, save.cause]);

function deliveryText({ state, stream, effect }: Save) {
  if (effect) return `Saved follow-up ${effect} is held.`;
  const label = stream === 'journal' ? 'Document' : 'Check';
  if (state === 'refused') return `${label} save refused. Draft kept on this PC.`;
  if (state === 'held') return `${label} draft is held in this session only.`;
  return 'Checking delivery. Draft kept on this PC.';
}

export class CheckDeliveryNotices {
  private readonly byDeal = new Map<string, Map<string, number>>();

  update(store: Store, dealId: string, { delivery, ...status }: CheckState) {
    const shown = this.byDeal.get(dealId) ?? new Map<string, number>();
    const saves = delivery?.saves ?? [];
    const wanted = new Map(saves.map((save) => [deliveryKey(save), save]));
    const showHistory = delivery?.incomplete && !saves.length;
    if (showHistory) {
      const key = 'history';
      if (!shown.has(key)) shown.set(key, store.toast('History still arriving', 'warn', undefined, 'stays'));
    }
    this.clearOld(store, shown, wanted, !!showHistory);
    for (const [key, save] of wanted) {
      if (!shown.has(key)) shown.set(key, this.showSave(store, dealId, save));
    }
    if (shown.size) this.byDeal.set(dealId, shown);
    else this.byDeal.delete(dealId);
    return status;
  }

  private clearOld(store: Store, shown: Map<string, number>, wanted: Map<string, Save>, showHistory: boolean) {
    for (const [key, notice] of shown) {
      if (wanted.has(key) || (key === 'history' && showHistory)) continue;
      store.hideToast(notice);
      shown.delete(key);
    }
  }

  private showDelivery(store: Store, dealId: string, delivery: CheckDelivery, previous: Save) {
    const shown = this.byDeal.get(dealId) ?? new Map<string, number>();
    const oldKey = deliveryKey(previous);
    const old = shown.get(oldKey);
    if (old !== undefined && !delivery.saves.some((save) => deliveryKey(save) === oldKey)) {
      store.hideToast(old);
      shown.delete(oldKey);
    }
    for (const save of delivery.saves) {
      const key = deliveryKey(save);
      if (!shown.has(key)) shown.set(key, this.showSave(store, dealId, save));
    }
    this.byDeal.set(dealId, shown);
  }

  private showSave(store: Store, dealId: string, save: Save) {
    const { docs, ai } = store.services;
    const retry = save.stream === 'journal' ? docs.retryJournalSave?.bind(docs) : ai.retryCheckSave?.bind(ai);
    const action = !save.effect && retry ? noticeIntentsFor(store).create('Check now', 'local', async () => {
      const result = await settled(() => retry(dealId, save.id));
      if (!result.ok) return { ...result, keepNotice: true };
      const { status, delivery } = result.value;
      if (delivery.saves.length) this.showDelivery(store, dealId, delivery, save);
      else await store.refreshChecked(dealId);
      const acted = ok({ kind: 'action' as const, data: null });
      return status === 'committed' ? acted : { ...acted, keepNotice: true };
    }) : undefined;
    return store.toast(deliveryText(save), 'warn', action, 'stays', save.cause, undefined, [dealId]);
  }
}
