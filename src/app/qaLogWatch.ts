import { control } from '../control';
import { cellValue, FIELDS, holds } from '../domain/logWrite';
import type { QaLog, Question } from '../domain/model';
import { logOf, qaLogStatus, sameLogLink, updateQaLog } from './qaLog';
import { readCells } from './qaLogCells';
import { conflictFor } from './recordBuckets';
import { settled } from './settled';
import type { State } from './state';
import type { Store } from './store';
import type { QuestionPublication } from './storePublications';

function needsSending(store: Store, log: QaLog, question: Question, previous?: Question): boolean {
  const sent = log.last?.sent[question.id];
  const read = sent && readCells(store, question, sent);
  return FIELDS.some((field) => {
    if (field === 'n' || log.mapping[field] == null) return false;
    const value = cellValue(question, field);
    if (previous && value === cellValue(previous, field)) return false;
    return read?.[field] === undefined ? value !== '' : !holds(question, field, read[field]);
  });
}

type Pending = { log: QaLog; questions: Set<string>; cancel: () => void };

function canUpdate(store: Store, dealId: string): boolean {
  const { running, outcome } = qaLogStatus(store, dealId);
  return !running && outcome?.kind !== 'retrying';
}

// #1739: Unchanged workbook bytes can be taken once the version choice that blocked them is resolved.
function conflictResolved(state: State, outcome: ReturnType<typeof qaLogStatus>['outcome']): boolean {
  if (outcome?.kind !== 'failed' || outcome.error.kind !== 'rejected') return false;
  const recordId = outcome.error.versionConflict?.recordId;
  return !!recordId && !conflictFor(state, recordId);
}

function hasUnsentEdit(store: Store, log: QaLog, question: Question, previous?: State): boolean {
  // #1739: A save can make a response reverted during the write differ from the new baseline.
  if (log.last && log.last !== previous?.deals[question.dealId]?.qaLogs[0]?.last) {
    return needsSending(store, log, question);
  }
  const before = previous?.questions[question.id];
  return before?.rev !== question.rev && needsSending(store, log, question, before);
}

/** A committed receipt names its changed rows. Reloads and a changed workbook baseline still need a full check. */
function questionsToCheck(state: State, previous?: State, change?: QuestionPublication): Question[] {
  if (previous && change?.before.questions === previous.questions && change.before.deals === previous.deals
    && state.deals === previous.deals) {
    return change.questions.map((id) => state.questions[id]).filter(Boolean);
  }
  return Object.values(state.deals).some((deal) => deal.qaLogs[0]) ? Object.values(state.questions) : [];
}

/** Collect app edits until the deal has been quiet for one log interval (#1739). */
function watchAppEdits(store: Store, active: () => boolean) {
  const pending = new Map<string, Pending>();
  let previous: State | undefined;

  const schedule = (dealId: string, entry: Pending) => {
    entry.cancel();
    entry.cancel = store.after(control.timings.logRetryEvery, async () => {
      if (!active()) return;
      const log = logOf(store, dealId);
      if (log && (!sameLogLink(log, entry.log) || qaLogStatus(store, dealId).running)) {
        // #1739: A move changes where the pending edits go, not whether they are sent.
        entry.log = log;
        schedule(dealId, entry);
        return;
      }
      pending.delete(dealId);
      if (!log || !canUpdate(store, dealId)) return;
      const { questions } = store.get();
      if ([...entry.questions].some((id) => questions[id] && needsSending(store, log, questions[id]))) {
        await updateQaLog(store, dealId);
      }
    });
  };

  const observe = (state: State, change?: QuestionPublication) => {
    if (!active() || state.boot.stage !== 'ready') return;
    if (previous?.questions === state.questions && previous.deals === state.deals) return;
    for (const question of questionsToCheck(state, previous, change)) {
      const dealId = question.dealId;
      const log = state.deals[dealId]?.qaLogs[0];
      if (!log || !hasUnsentEdit(store, log, question, previous)) continue;
      let entry = pending.get(dealId);
      if (!entry) {
        entry = { log, questions: new Set(), cancel: () => {} };
        pending.set(dealId, entry);
      }
      entry.log = log;
      entry.questions.add(question.id);
      schedule(dealId, entry);
    }
    previous = state;
  };

  const off = store.subscribeQuestionChanges(observe);
  observe(store.get());
  return {
    pending,
    stop() {
      off();
      for (const entry of pending.values()) entry.cancel();
    },
  };
}

/** Poll linked logs without parsing unchanged workbooks (#1739). */
export function watchQaLogs(store: Store): () => void {
  const files = store.services.qaLogs;
  if (!files) return () => {};
  let stopped = false;
  let started = false;
  let cancelPoll = () => {};
  const active = () => !stopped && !store.quiescing;
  const edits = watchAppEdits(store, active);

  const round = async () => {
    for (const deal of Object.values(store.get().deals)) {
      if (!active()) return;
      const log = deal.qaLogs[0];
      if (!log || !canUpdate(store, deal.id)) continue;
      const stamp = await settled(() => files.stamp({ folder: log.folder, file: log.file }));
      if (!active() || logOf(store, deal.id) !== log || !canUpdate(store, deal.id)) continue;
      const status = qaLogStatus(store, deal.id);
      const seen = status.stamp ?? log.last?.stamp;
      const retainedDue = status.retainedRetryAt !== undefined && Date.now() >= status.retainedRetryAt;
      // #1739: A failed read or save leaves work for the next poll even if the bytes are unchanged.
      const failed = status.outcome?.kind === 'failed' && status.outcome.error.kind === 'failed';
      // An unknown initial stamp must not send an app burst before it settles.
      const changed = stamp.ok && (failed || conflictResolved(store.get(), status.outcome)
        || (stamp.value !== seen && (seen || !edits.pending.has(deal.id))));
      if (stamp.ok && (changed || retainedDue)) {
        await updateQaLog(store, deal.id, { observedStamp: stamp.value, retainedFollowUp: !changed });
      } else if (store.get().dealLoad[deal.id] !== 'loaded') {
        // Boot reads deal headers only. Load the questions to recover any unsent edits after a restart.
        await store.loadDeal(deal.id, { gaps: false });
      }
    }
    if (active()) cancelPoll = store.after(control.timings.logRetryEvery, round);
  };

  const start = (state: State) => {
    if (!active() || started || state.boot.stage !== 'ready') return;
    started = true;
    cancelPoll = store.after(control.timings.logRetryEvery, round);
  };
  const off = store.subscribe(start);
  start(store.get());
  return () => {
    stopped = true;
    off();
    edits.stop();
    cancelPoll();
  };
}
