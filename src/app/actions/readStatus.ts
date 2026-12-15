/** Read a deal’s progress and work in flight, or the current app status. */
import { APP_VERSION } from '../appVersion';
import { z } from 'zod';
import type { Deal } from '../../domain/model';
import { documentCounts } from '../documentCounts';
import { ok } from '../../domain/result';
import { defineAction } from '../action';
import {
  checkLine, checklistStandingCounts, competingVersions, dealLockReason, findingCounts, firmListRows, firmListTotals,
  indexingTotals,
  questionCounts,
} from '../dealCounts';
import { autoRunStatus } from '../autoRunTick';
import { keyInformationError } from '../keyInformationStatus';
import type { State } from '../state';
import type { Store } from '../store';
import { unresolvedProgress } from '../unresolvedProgress';
import { dealField, readDeal } from './reads';

/** The last check of the deal and which check is due (`line`: running, failed, left out, spot check, unchecked). */
function checkOf(state: State, deal: Deal) {
  const check = state.checks[deal.id];
  if (!check) return null;
  const { at, failedAt, busy, left, offerDeep } = check;
  const line = checkLine(state, deal.id);
  return { at, failedAt: failedAt ?? null, busy: busy ?? null, left: left ?? null, offerDeep, line };
}

/** The deal's work that stopped before it finished, with the handle `Retry` and `DiscardOperation` take. */
function interruptedOf(store: Store, dealId: string) {
  return store.interruptedOps()
    .filter((op) => op.dealId === dealId)
    .map(({ id, command, targets, state, error, startedAt, inverse }) => (
      { id, command, targets, state, error: error ?? null, startedAt, hasInverse: !!inverse }
    ));
}

function indexingOf(state: State, deal: Deal) {
  const { activity } = state;
  return {
    ...indexingTotals(state, deal),
    stalled: activity.indexStalled.includes(deal.id),
    waiting: activity.indexWaiting[deal.id] ?? null,
    why: activity.indexWhy[deal.id] ?? null,
  };
}

/** The folders of this deal the app cannot find on this PC (the search's totals span every deal: left out). */
function missingFoldersOf(state: State, dealId: string) {
  const search = state.activity.missingFolders;
  if (!search) return null;
  return {
    folders: search.tops.flatMap(({ top, folders }) => (
      folders.filter((folder) => folder.dealId === dealId).map((folder) => ({ top, ...folder }))
    )),
    empty: (search.empty ?? []).filter((folder) => folder.dealId === dealId),
  };
}

function dealStatus(store: Store, deal: Deal) {
  const state = store.get();
  const { activity } = state;
  return {
    deal: { id: deal.id, name: deal.name, stage: deal.stage },
    counts: {
      questions: questionCounts(state, deal.id),
      findings: findingCounts(state, deal.id),
      checklist: checklistStandingCounts(state, deal.id),
    },
    competingVersions: competingVersions(state, deal.id),
    check: checkOf(state, deal),
    keyInformationError: keyInformationError(store.services.local, deal),
    autoRun: autoRunStatus(store, deal.id),
    draftAll: activity.batch?.dealId === deal.id
      ? { total: activity.batch.total, done: activity.batch.done, stopping: activity.batch.stopping } : null,
    reassessing: activity.reassessing.filter((id) => state.findings[id]?.dealId === deal.id),
    memo: activity.memoBusy.includes(deal.id),
    indexing: indexingOf(state, deal),
    reviewProgress: state.progress[deal.id] ?? null,
    unresolvedSearch: unresolvedProgress(store, deal.id),
    missingFolders: missingFoldersOf(state, deal.id),
    interrupted: interruptedOf(store, deal.id),
    readOnly: dealLockReason(state, deal, store.readOnly()),
    qaLog: deal.qaLogs[0] ?? null,
    can: state.can,
  };
}

export const DealStatus = defineAction({
  name: 'DealStatus',
  description: "Read a deal's status as of now: it first re-reads the last check, the review progress and the "
    + 'checklist, and starts a check the person asked for that was waiting for sync. Returns counts, the last '
    + 'check, the lookup and first check owed after indexing, a key information lookup failure, Draft all, memo '
    + 'and indexing progress, stopped work, missing folders, '
    + 'why the deal is read-only and the Q&A log',
  confirms: false,
  input: z.object({ deal: dealField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const { id } = deal.value;
    await Promise.all([store.refreshChecked(id), store.refreshProgress(id), store.refreshChecklist(id)]);
    const status = dealStatus(store, store.get().deals[id] ?? deal.value);
    const documents = await documentCounts(store.services.docs, id);
    if (!documents.ok) return documents;
    if (!documents.value) return ok(status);
    return ok({ ...status, indexing: { ...status.indexing, documents: documents.value } });
  },
});

export const AppStatus = defineAction({
  name: 'AppStatus',
  description: 'Read the app status: version, account, connection, sign-in, models, notices and the firm lists '
    + 'with who brought each in, when, and its versions',
  confirms: false,
  input: z.object({}),
  async run(store) {
    const state = store.get();
    return ok({
      version: APP_VERSION,
      boot: state.boot,
      can: state.can,
      user: state.user,
      connection: state.net,
      sync: state.sync,
      signin: state.signin ?? null,
      models: state.models,
      defaultModel: state.sessionDefaultModel,
      notices: state.ui.toasts.map(({ id, text, sticky, action }) => (
        { id, text, sticky: !!sticky, action: action ?? null }
      )),
      firmLists: firmListRows(state),
      firmTotals: firmListTotals(state),
    });
  },
});
