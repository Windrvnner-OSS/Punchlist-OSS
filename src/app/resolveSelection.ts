import { qaLogVersion } from './qaLogVersion';
import { keptFieldKeys, queuePosition } from './conflictView';
import { editResponseMerge, responseMergeView } from './drafting';
import { type VersionPick } from './qaLog';
import { inTwoVersions } from './qaView';
import { qaKept, type State } from './state';
import type { Question } from '../domain/model';

export type DisplayedMerge = { text: string; busy: boolean; error: string };
type ReviewedVersion = { questionId: string; seen: string };
type Choice = { review: ReviewedVersion; pick: VersionPick };

type ResolveProjection = {
  q: Question | undefined;
  kept: ReturnType<typeof qaKept>;
  resp: boolean;
  others: ReturnType<typeof keptFieldKeys>['others'];
  review?: ReviewedVersion;
  hasKept: boolean;
  left: number;
  appText: string;
  logText: string;
  at: number;
  canDraft: boolean;
};

export function resolveProjection(
  state: State, dealId: string, questionId: string, queue: string[],
): ResolveProjection {
  const seen = qaLogVersion(state.deals[dealId]?.qaLogs[0]?.last);
  const q: Question | undefined = state.questions[questionId];
  const kept = q ? qaKept(state, q) : {};
  const { hasResponse: resp, others } = keptFieldKeys(kept);
  const hasKept = Object.keys(kept).length > 0;
  const review = q?.dealId === dealId && seen && hasKept ? { questionId, seen } : undefined;
  return {
    q, kept, resp, others, review, hasKept, left: inTwoVersions(state, dealId).length,
    appText: q?.response ?? '', logText: kept.response ?? '', at: queuePosition(queue, questionId, 0),
    canDraft: state.can.merge && hasKept,
  };
}

export function chooseShownVersion(review: ReviewedVersion | undefined, pick: VersionPick): Choice | undefined {
  return review && { review, pick };
}

export function shownVersionPick(review: ReviewedVersion | undefined, choice: Choice | undefined) {
  return review && review.questionId === choice?.review.questionId && review.seen === choice.review.seen
    ? choice.pick : null;
}

export function keptMergeSelection(questionId: string) {
  const { draft, busy } = responseMergeView(questionId);
  return { text: draft?.text ?? '', busy, error: '' };
}

export function mergeReply(questionId: string, before: DisplayedMerge, error?: string): DisplayedMerge {
  return {
    text: responseMergeView(questionId).draft?.text ?? before.text, busy: false,
    error: error === undefined ? '' : `No merged draft: ${error}`,
  };
}

export function showRequestedMerge(merged: DisplayedMerge, choice: Pick<DisplayedMerge, 'text' | 'busy'>) {
  return { text: choice.busy ? merged.text : choice.text, busy: choice.busy, error: '' };
}

export function editResolveMerge(questionId: string, merged: DisplayedMerge, text: string): DisplayedMerge {
  editResponseMerge(questionId, text);
  return { ...merged, text };
}

type MergeFields = ReturnType<typeof responseMergeView>['fields'];

export function resolveKeepRequest(
  dealId: string, queue: string[], review: ReviewedVersion | undefined, choice: Choice | undefined,
  merged: Pick<DisplayedMerge, 'text' | 'busy'>, fields: MergeFields,
) {
  const pick = shownVersionPick(review, choice);
  if (!review || !pick || (pick === 'merged' && (merged.busy || !merged.text.trim()))) return;
  return { name: 'KeepQaLogVersion' as const, input: { dealId, queue, ...review, pick, merged: merged.text, fields } };
}
