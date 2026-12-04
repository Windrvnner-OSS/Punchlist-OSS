import { responseMergeView, setResponseMergeSide } from './drafting';
import type { VersionPick } from './qaLog';
import { chooseShownVersion, resolveKeepRequest, shownVersionPick } from './resolveSelection';
import { versionFieldSide } from './versionFieldSide';

type Review = Parameters<typeof chooseShownVersion>[0];

// #1739: Keep reads the latest choices for the workbook version the person actually reviewed.
export function resolveReviewSelection(dealId: string, questionId: string, queue: string[]) {
  let choice: ReturnType<typeof chooseShownVersion>;
  let fields = responseMergeView(questionId).fields;
  return {
    pick: (review: Review) => shownVersionPick(review, choice),
    choose: (review: Review, pick: VersionPick) => { choice = chooseShownVersion(review, pick); },
    side: (key: string) => versionFieldSide('merged', fields, key),
    setSide(key: string, side: 'app' | 'log') {
      fields = setResponseMergeSide(questionId, fields, key, side);
    },
    request(review: Review) {
      const { draft, busy } = responseMergeView(questionId);
      return resolveKeepRequest(dealId, queue, review, choice, { text: draft?.text ?? '', busy }, fields);
    },
  };
}
