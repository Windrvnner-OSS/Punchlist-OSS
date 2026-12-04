import { noticeEffect } from '../app/noticeIntents';
import { updateQaLog, type QaLogUpdateOutcome } from '../app/qaLog';
import type { Store } from '../app/store';
import { placeKept } from './placeKept';
import { openResolve } from './resolve';

const count = (value: number) => value.toLocaleString('en-US');
const filed = (value: number) => value
  ? `${count(value)} ${value === 1 ? 'edit' : 'edits'} not fully merged, filed in the archive`
  : '';
const summary = (...parts: (string | 0)[]) => parts.filter(Boolean).join(' · ');

function showUpdated(store: Store, dealId: string, outcome: Extract<QaLogUpdateOutcome, { kind: 'updated' }>) {
  const { counts, versions, clashed, action } = outcome;
  const did = [
    counts.changed && `${count(counts.changed)} changed in the log`,
    counts.added && `${count(counts.added)} added`,
    counts.answered && `${count(counts.answered)} answered`,
    counts.updated && `${count(counts.updated)} updated`,
  ].filter(Boolean).join(', ');
  const text = summary(filed(counts.unmerged), versions && `${count(versions)} in two versions`,
    clashed && `${count(clashed)} kept as in the file`, did);
  if (action?.kind === 'resolve') {
    store.toast(text, 'warn', noticeEffect(store, 'Resolve', 'local', () => openResolve(store, dealId)), true);
  } else if (action?.kind === 'show') {
    const show = () => store.ui({ selectedQuestion: action.questionId });
    store.toast(text, 'warn', noticeEffect(store, 'Show', 'local', show), true);
  } else if (counts.unmerged) store.toast(text, 'warn', undefined, true);
  else store.toast(did ? `Q&A log updated · ${did}` : 'Q&A log is up to date', 'done');
}

function showCanceled(store: Store, outcome: Extract<QaLogUpdateOutcome, { kind: 'canceled' }>) {
  const changed = outcome.logChanged ? 'Q&A log update stopped · the linked log changed' : '';
  const text = summary(changed, filed(outcome.unmerged ?? 0));
  if (text) store.toast(text, 'warn', undefined, true);
}

export function showQaLogUpdate(store: Store, dealId: string) {
  return updateQaLog(store, dealId, {
    place: placeKept(store, dealId),
    announce: (outcome) => {
      switch (outcome.kind) {
        case 'busy':
          store.toast('Q&A log is being updated', 'done');
          break;
        case 'failed':
          store.toast(summary(filed(outcome.unmerged), `Q&A log not updated: ${outcome.error.message}`),
            'warn', undefined, !!outcome.unmerged);
          break;
        case 'retrying': {
          const message = outcome.by ? `${outcome.by} has the Q&A log open · retrying`
            : 'The Q&A log is in use elsewhere · retrying';
          const toast = store.toast(message, 'warn', noticeEffect(store, 'Retry Now', 'local', outcome.retry), true);
          return () => store.dismissToast(toast);
        }
        case 'retryLimit': {
          const unit = outcome.minutes === 1 ? 'minute' : 'minutes';
          store.toast(`Q&A log not updated · in use elsewhere for ${outcome.minutes} ${unit}`, 'warn',
            noticeEffect(store, 'Retry', 'local', outcome.retry), true);
          break;
        }
        case 'created':
          store.toast(summary('Q&A log made', filed(outcome.unmerged)),
            outcome.unmerged ? 'warn' : 'done', undefined, !!outcome.unmerged);
          break;
        case 'updated':
          showUpdated(store, dealId, outcome);
          break;
        case 'canceled':
          showCanceled(store, outcome);
          break;
      }
      return undefined;
    },
  });
}
