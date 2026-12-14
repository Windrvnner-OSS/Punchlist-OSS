/**
 * A batch of a check round that this PC took and may no longer write: it slept, rejoined, left, or the round ended
 * under it. The batch is dropped, and `why` says which of these it was, so the drop is kept in the failure log and
 * never lost without a word (Decision: No error is thrown away). A drop made by this PC's own stop or close (`byStop`)
 * is no failure and is not kept: the stop's cut is no failure (`src/backend/stopped.ts`).
 */
export class StaleBatch extends Error {
  constructor(readonly why: string, readonly byStop = false) {
    super(`A check batch was dropped: ${why}`);
    this.name = 'StaleBatch';
  }
}
