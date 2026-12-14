/**
 * A batch of a check round that this PC took and may no longer write: it slept, rejoined, left, or the round ended
 * under it. The batch is dropped, and `why` says which of these it was, so the drop is kept in the failure log and
 * never lost without a word (Decision: No error is thrown away).
 */
export class StaleBatch extends Error {
  constructor(readonly why: string) {
    super(`A check batch was dropped: ${why}`);
    this.name = 'StaleBatch';
  }
}
