import { z } from 'zod';
import { ok } from '../domain/result';
import { actionParseFailure } from './action';
import type { ConfirmationRegistry } from './actionConfirmation';
import { loadedDeal } from './actions/loadedDeal';
import type { ActionOutcome, CatalogRequest } from './dispatchCatalog';
import { keepReviewedVersion, requestReviewedMerge } from './resolveWorkflow';
import { chooseLogFolder, markQaLogSeen, updateQaLog } from './qaLog';
import { announceQaLogUpdate, logUpdateResult } from './qaLogNotice';
import type { Store } from './store';
import { windowKeptPlacement } from './windowKeptLog';
import { previewWindowUndoImport } from './windowUndoImport';

const deal = z.strictObject({ dealId: z.string().min(1) });
const requestSchema = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('UpdateQaLog'), input: deal }),
  z.strictObject({ name: z.literal('ChooseLogFolder'), input: deal }),
  z.strictObject({ name: z.literal('PreviewUndoLastImport'), input: deal }),
  z.strictObject({ name: z.literal('MarkQaLogSeen'), input: z.strictObject({ questionId: z.string().min(1) }) }),
  z.strictObject({
    name: z.literal('SelectResolveMerge'),
    input: deal.extend({ questionId: z.string().min(1), seen: z.string().min(1), again: z.boolean() }),
  }),
  z.strictObject({
    name: z.literal('KeepQaLogVersion'),
    input: deal.extend({
      questionId: z.string().min(1),
      pick: z.enum(['app', 'log', 'merged']),
      merged: z.string(),
      fields: z.record(z.string(), z.enum(['app', 'log'])),
      seen: z.string().min(1),
      queue: z.array(z.string()).optional(),
    }),
  }),
]);

export type ResolveMergeOutcome = { kind: 'resolveMerge'; choice?: { text: string; busy: boolean } };
export type WindowQaLogRequest = z.infer<typeof requestSchema>;
type Session = { live: () => boolean; confirmations: ConfirmationRegistry };
const names = new Set<string>(requestSchema.options.map((option) => option.shape.name.value));

// #1739: The log's picker, notices and interactive receipts are install-local window workflows.
export function dispatchWindowQaLog(store: Store, request: CatalogRequest, session: Session) {
  if (!names.has(request.name)) return;
  const parsed = requestSchema.safeParse({ name: request.name, input: request.input });
  return parsed.success ? runWindowQaLog(store, parsed.data, session) : actionParseFailure(parsed.error);
}

async function runWindowQaLog(store: Store, request: WindowQaLogRequest, session: Session) {
  if (request.name === 'MarkQaLogSeen') {
    markQaLogSeen(store, request.input.questionId);
    return ok<ActionOutcome>({ kind: 'action', data: null });
  }
  const { dealId } = request.input;
  switch (request.name) {
    case 'ChooseLogFolder': {
      const result = await chooseLogFolder(store, dealId, session.live);
      return result.ok ? ok<ActionOutcome>({ kind: 'action', data: result.value }) : result;
    }
    case 'UpdateQaLog': {
      const loaded = await loadedDeal(store, dealId);
      if (!loaded.ok) {
        const outcome = { kind: 'failed' as const, error: loaded.error, unmerged: 0 };
        if (session.live()) announceQaLogUpdate(store, dealId, outcome);
        return logUpdateResult(outcome);
      }
      const outcome = await updateQaLog(store, dealId, {
        live: session.live,
        place: windowKeptPlacement(store, dealId, session.confirmations),
        announce: (outcome) => announceQaLogUpdate(store, dealId, outcome),
      });
      return logUpdateResult(outcome);
    }
    case 'SelectResolveMerge':
      return requestReviewedMerge(store, request.input);
    case 'KeepQaLogVersion':
      return keepReviewedVersion(store, request.input, session.live);
    case 'PreviewUndoLastImport':
      return previewWindowUndoImport(store, dealId, session.confirmations);
  }
}
