import { ok } from '../domain/result';
import type { CheckDelivery, CheckState } from '../ports';
import { noticeIntentsFor } from './noticeIntents';
import { settled } from './settled';
import type { Store } from './store';

type Save = CheckDelivery['saves'][number];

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
    const wanted = new Map(saves.map((save) =>
      [JSON.stringify([save.stream, save.id, save.effect, save.state, save.cause]), save]));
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

  private showSave(store: Store, dealId: string, save: Save) {
    const { docs, ai } = store.services;
    const retry = save.stream === 'journal' ? docs.retryJournalSave?.bind(docs) : ai.retryCheckSave?.bind(ai);
    const action = !save.effect && retry ? noticeIntentsFor(store).create('Check now', 'local', async () => {
      const result = await settled(() => retry(dealId, save.id));
      if (!result.ok) return { ...result, keepNotice: true };
      await store.refreshChecked(dealId);
      return ok({ kind: 'action', data: null });
    }) : undefined;
    return store.toast(deliveryText(save), 'warn', action, 'stays', save.cause, undefined, [dealId]);
  }
}
