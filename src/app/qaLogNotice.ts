import { ok } from '../domain/result';
import { withoutRetry } from './actions/updateQaLog';
import type { QaLogUpdateOutcome } from './qaLog';
import { inTwoVersions } from './qaView';
import type { Store } from './store';

export const logUpdateResult = (outcome: QaLogUpdateOutcome) =>
  ok({ kind: 'action' as const, data: withoutRetry(outcome) });

const empty = () => ok({ kind: 'action' as const, data: null });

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
    const resolve = store.createNoticeIntent('Resolve', async () => {
      const questionId = inTwoVersions(store.get(), dealId)[0]?.id;
      if (questionId) store.ui({ selectedQuestion: questionId, dialog: { kind: 'resolveQa', dealId, questionId } });
      return empty();
    });
    store.toast(text, 'warn', resolve, true);
  } else if (action?.kind === 'show') {
    const show = store.createNoticeIntent('Show', async () => {
      store.ui({ selectedQuestion: action.questionId });
      return empty();
    });
    store.toast(text, 'warn', show, true);
  } else if (counts.unmerged) store.toast(text, 'warn', undefined, true);
  else store.toast(did ? `Q&A log updated · ${did}` : 'Q&A log is up to date', 'done');
}

function showCanceled(store: Store, outcome: Extract<QaLogUpdateOutcome, { kind: 'canceled' }>) {
  const changed = outcome.logChanged ? 'Q&A log update stopped · the linked log changed' : '';
  const text = summary(changed, filed(outcome.unmerged ?? 0));
  if (text) store.toast(text, 'warn', undefined, true);
}

// #1739: Scheduled attempts and foreground attempts publish the same window notices.
export function announceQaLogUpdate(store: Store, dealId: string, outcome: QaLogUpdateOutcome) {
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
      const retry = store.createNoticeIntent('Retry Now', async () => logUpdateResult(await outcome.retry()));
      const notice = store.toast(message, 'warn', retry, true);
      return () => { store.dismissToast(notice); };
    }
    case 'retryLimit': {
      const unit = outcome.minutes === 1 ? 'minute' : 'minutes';
      const retry = store.createNoticeIntent('Retry', async () => logUpdateResult(await outcome.retry()));
      store.toast(`Q&A log not updated · in use elsewhere for ${outcome.minutes} ${unit}`, 'warn', retry, true);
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
}
